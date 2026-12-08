"""Freeze the first eligible daily ranking and report paired RQAlpha results."""
import json
from datetime import date, datetime
from math import isfinite
from statistics import fmean


FORMULA = "金砖共振"
TARGET = 20
HORIZONS = (2, 3)


def read_config(replay):
    try:
        cfg = json.loads((replay / "gold-top1-config.json").read_text(encoding="utf-8"))
        after = cfg["after"]
        return after if cfg["version"] == 1 and date.fromisoformat(after).isoformat() == after else None
    except (OSError, ValueError, KeyError, TypeError):
        return None


def captured_cohort(group):
    """The cohort is fixed using the original same-day report's closing amounts."""
    stamp = group["date"]
    captured = group.get("goldAmounts")
    if not isinstance(captured, dict) or captured.get("date") != stamp:
        return None
    try:
        if datetime.fromisoformat(captured["capturedAt"]).date().isoformat() != stamp:
            return None
        amounts = captured["amounts"]
        raw_candidates = [dict(code=row["code"], name=row["name"], reportStatus=row["reportStatus"])
                          for row in group["signals"] if FORMULA in row["formulas"]]
        if set(amounts) != {row["code"].split(".")[0] for row in raw_candidates}:
            return None
        for row in raw_candidates:
            amount = amounts[row["code"].split(".")[0]]
            if not isinstance(amount, (int, float)) or not isfinite(amount) or amount <= 0:
                return None
            row["amount"] = amount
        candidates = [row for row in raw_candidates if row["reportStatus"] == "kept"]
    except (AttributeError, KeyError, TypeError, ValueError):
        return None
    return sorted(candidates, key=lambda row: (-row["amount"], row["code"]))


def freeze(replay, groups, calendar):
    after = read_config(replay)
    if after is None:
        return None
    file = replay / "gold-top1-v2.json"
    source = file if file.exists() else replay / "gold-top1.json"
    prior = json.loads(source.read_text(encoding="utf-8")) if source.exists() else {}
    if prior.get("after") != after or prior.get("version") not in (1, 2):
        prior = {}
    if prior.get("closed") is True or prior.get("cohortsFrozen") is True:
        if prior.get("version") == 2 and prior.get("closed") is True:
            return None
        return file, prior, {**prior, "version": 2, "cohortsFrozen": True,
                             "days": [dict(row) for row in prior["days"]]}
    timely = {day for day, group in groups.items() if day > after and group.get("publishedSameDay")}
    start = prior.get("start") or min(timely, default=None)
    days = sorted(day for day in set(calendar) | timely if start and day >= start)[:TARGET]
    historical = {row["date"]: row for row in prior.get("days", [])}
    cohorts = []
    for day in days:
        old = historical.get(day, {})
        candidates = old.get("candidates")
        if candidates is not None:
            candidates = [c for c in candidates if c.get("reportStatus") == "kept"]
        elif day in timely:
            candidates = captured_cohort(groups[day])
        cohorts.append(dict(date=day, candidates=candidates,
                            state=("noReport" if day not in timely else "noAmounts") if candidates is None
                            else ("ranked" if candidates else "noSignal")))
    return file, prior, dict(version=2, after=after, start=start, target=TARGET, days=cohorts)


def slot_return(execution, budget):
    if execution["status"] == "buyRejected":
        return 0
    if execution["status"] not in ("filled", "delayed"):
        return None
    cost = execution["entry"]["price"] * execution["quantity"] + execution["entry"]["fees"]
    return execution["netReturn"] * cost / budget


def complete(record, ledger, calendar, terms):
    """Compare both sides on identical completed sessions, with rejected slots in cash."""
    positions = {day: i for i, day in enumerate(calendar)}
    for row in record["days"]:
        candidates = row["candidates"]
        day = row["date"]
        index = positions.get(day)
        row["outcomes"] = {}
        for horizon in HORIZONS:
            result = dict(top=None, all=None, topStatus=None, reason="")
            if candidates and index is not None and index + horizon < len(calendar):
                executions = [ledger[f"{day}/{candidate['code']}"][str(horizon)] for candidate in candidates]
                top = executions[0]
                values = [slot_return(ex, terms["budget"]) for ex in executions]
                result.update(top=values[0], topStatus=top["status"], reason=top["reason"])
                if None not in values:
                    result["all"] = fmean(values)
            row["outcomes"][str(horizon)] = result
    metrics = {}
    for horizon in HORIZONS:
        pairs = [row["outcomes"][str(horizon)] for row in record["days"]
                 if row["outcomes"][str(horizon)]["all"] is not None]
        metrics[str(horizon)] = dict(days=len(pairs),
            top=fmean(x["top"] for x in pairs) if pairs else None,
            all=fmean(x["all"] for x in pairs) if pairs else None,
            delta=fmean(x["top"] - x["all"] for x in pairs) if pairs else None)
    days = record["days"]
    last = positions.get(days[-1]["date"]) if days else None
    closed = len(days) == record["target"] and last is not None and last + max(HORIZONS) < len(calendar) and all(
        row["state"] != "ranked" or all(row["outcomes"][str(h)]["all"] is not None for h in HORIZONS)
        for row in days
    )
    record.update(metrics=metrics, quoteThrough=calendar[-1], terms=terms, closed=closed)
    return record
