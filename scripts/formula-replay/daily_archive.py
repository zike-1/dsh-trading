"""Admit complete published report archives and settle them against verified local closes."""
import json
import re
from collections import Counter
from datetime import date
from math import isfinite


def signal_code(code):
    if isinstance(code, str) and re.fullmatch(r"(?:60|00)\d{4}", code):
        return code + (".SH" if code.startswith("60") else ".SZ")
    return None


def read_published(file, formulas):
    try:
        day = date.fromisoformat(file.stem).isoformat()
        candidate = json.loads(file.read_text(encoding="utf-8"))
        if not isinstance(candidate, dict):
            return None
        stamp = day.replace("-", "")
        if candidate["date"] != day or candidate["data_date"] != stamp:
            return None
        if candidate["dsh_sync"]["ok"] is not True:
            return None
        selection = candidate["selection"]
        if selection["errors"] != 0 or type(selection["scanned"]) is not int or selection["scanned"] <= 0:
            return None
        block_counts = {block["name"]: block["count"] for block in candidate["blocks"] if block["known"] is True}
        if not set(formulas).issubset(block_counts):
            return None
        rows, counts, published = {}, Counter(), []
        for kept, block in [(True, candidate["picks"]), (False, candidate["dropped"])]:
            for record in block:
                code = signal_code(record["code"])
                if not code or code in rows:
                    return None
                if kept and record["as_of"].replace("-", "") != stamp:
                    return None
                if kept:
                    published.append(code)
                names = [name for name in formulas if name in record["sources"]]
                counts.update(names)
                rows[code] = dict(date=day, code=code, name=record["name"] or code, formulas=names,
                                  industry=record.get("industry") or "", crossDate=None, daysAbove=None,
                                  returns={"2":None,"3":None},
                                  reportStatus="kept" if kept else "dropped",
                                  reportReason="" if kept else record["reason"])
        if sorted(published) != sorted(candidate["dsh_sync"]["symbols"]):
            return None
        if any(counts[formula] != block_counts[formula] for formula in formulas):
            return None
        return dict(date=day, signals=[r for _, r in sorted(rows.items()) if r["formulas"]],
                    publishedSameDay=str(candidate.get("generated_at", ""))[:10] == day,
                    goldAmounts=candidate.get("gold_observation_amounts"))
    except (OSError, ValueError, TypeError, IndexError, KeyError, AttributeError):
        return None


def needs_resettlement(execution):
    # Old ledgers used the same reason for a missing bar and a suspension.
    return (execution["status"] in ("pending", "exitBlocked", "quoteMissing")
            or "无日线或停牌" in execution["reason"])


def baseline_open_rows(snapshot, outcomes):
    return [row for row in snapshot["signals"]
            if any(needs_resettlement(x) for x in outcomes[f"{row['date']}/{row['code']}"].values())]


def add_quote_stats(data, row, pos, iso):
    from modules.tdx_formulas import EMA, MA
    code, day = row["code"], row["date"]
    if not row["industry"]:
        row["industry"] = data.stocks.get(code, {}).get("industry", "")
    raw = data.client.raw_series(code)
    if raw is None or day not in pos:
        return
    np = data.np
    idx = np.searchsorted(raw["date"], int(day.replace("-", "")))
    if idx == len(raw["date"]) or iso(raw["date"][idx]) != day:
        return
    symbol = data.tdx.to_symbol(code)
    actions = data.events.get(symbol)
    start = max(0,idx - 499)
    dates = raw["date"][start:idx+1]
    a, b = data.tdx.tdx_qfq_coefficients(dates, actions)
    close = data.tdx._round_half_up(a*raw["close"][start:idx+1]+b,2)
    if len(close) >= 114:
        above = EMA(EMA(close,10),10) > sum(MA(close,n) for n in (14,28,57,114))/4
        below = np.flatnonzero(~above)
        cross = int(below[-1]+1) if len(below) else 0
        row["daysAbove"] = len(close)-cross
        row["crossDate"] = iso(dates[cross]) if cross < len(close) else None
    for h in (2,3):
        target = pos[day]+h
        if target >= len(data.sessions):
            continue
        entry = int(data.sessions[pos[day]+1].replace("-", ""))
        exit_date = int(data.sessions[target].replace("-", ""))
        j,k = np.searchsorted(raw["date"], [entry,exit_date])
        if k >= len(raw["date"]) or raw["date"][j] != entry or raw["date"][k] != exit_date:
            continue
        if min(raw["volume_shares"][j],raw["volume_shares"][k]) <= 0:
            continue
        sl = slice(j-1,k+1)
        scales = data.tdx.ratio_qfq_factors(raw["date"][sl],raw["close"][sl],actions)
        bought = scales[1]*raw["open"][j]
        sold = scales[-1]*raw["close"][k]
        if min(sold,bought)>0 and isfinite(sold/bought):
            row["returns"][str(h)] = round(float((sold/bought-1)*100),6)
