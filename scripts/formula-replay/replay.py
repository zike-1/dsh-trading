"""Read-only TDX quote adapter and RQAlpha order-by-order historical replay."""
import argparse
import hashlib
import json
import math
import sys
import tempfile
from collections import Counter, defaultdict
from copy import deepcopy
from statistics import fmean, median
from datetime import date, datetime, time, timedelta, timezone
from decimal import Decimal, ROUND_HALF_UP
from importlib.metadata import version
from pathlib import Path
from types import SimpleNamespace as Record

from dateutil.relativedelta import relativedelta

from rqalpha.const import INSTRUMENT_TYPE, MATCHING_TYPE, POSITION_EFFECT, SIDE
from rqalpha.core.events import EVENT
from rqalpha.environment import Environment
from rqalpha.interface import TransactionCost
from rqalpha.model.instrument import Instrument
from rqalpha.model.order import MarketOrder, Order
from rqalpha.mod.rqalpha_mod_sys_simulation.matcher import DefaultBarMatcher
from rqalpha.mod.rqalpha_mod_sys_transaction_cost.deciders import StockTransactionCostDecider

from daily_archive import add_quote_stats, baseline_open_rows, needs_resettlement, read_published
from gold_observation import complete as complete_gold_observation, freeze as freeze_gold_observation

BUDGET = 10_000
COMMISSION = 0.00025
MINIMUM_COMMISSION = 5
TRANSFER = 0.00001
STAMP_DUTY = 0.0005
SLIPPAGE_BP = 5
ST_LIMIT_CHANGE = "2026-07-06"
FORMULAS = ("B1选股", "金砖共振", "金砖修正")


class CostModel(StockTransactionCostDecider):
    def calc(self, args):
        rq_cost = super().calc(args)
        return TransactionCost(rq_cost.commission, rq_cost.tax, args.price * args.quantity * TRANSFER)


def cent(amount):
    return Decimal(str(amount)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)


class MarketData:
    def __init__(self, list_dates):
        self.list_dates = list_dates
        self.instruments = {}

    def load(self, symbol, raw):
        if symbol not in self.instruments:
            number, exchange = symbol.split(".")
            growth = number.startswith("30")
            star = number.startswith(("688", "689"))
            self.instruments[symbol] = Instrument(dict(
                order_book_id=symbol, symbol=number, type="CS", round_lot=200 if star else 100,
                board_type="KSH" if star else ("GEM" if growth else "MainBoard"),
                listed_date=self.list_dates[number], exchange=exchange,
            ))
        self.bar = Record(**raw) if raw else Record(open=0, close=0, volume=0, reference=0, limit_rate=0)
        reference = cent(self.bar.reference)
        limit_rate = Decimal(str(self.bar.limit_rate))
        self.up = float(cent(reference * (1 + limit_rate)))
        self.down = float(cent(reference * (1 - limit_rate)))

    def instrument_not_none(self, symbol):
        return self.instruments[symbol]

    def get_active_instrument(self, symbol, _date):
        return self.instrument_not_none(symbol)

    def get_tick_size(self, _symbol):
        return 0.01

    def get_bar(self, _symbol, _time, _frequency):
        return self.bar

    def get_last_price(self, _symbol):
        return self.bar.reference

    def get_limit_up(self, _symbol):
        return self.up

    def get_limit_down(self, _symbol):
        return self.down


class IndependentLot:
    def __init__(self):
        self.cash = BUDGET
        self.buy_day = None
        self.shares = 0

    def calc_close_today_amount(self, _symbol, qty, _direction, effect):
        if effect == POSITION_EFFECT.CLOSE:
            assert qty == self.shares and self.buy_day < Environment.get_instance().trading_dt.date(), "T+1"
        return 0


class Engine:
    def __init__(self, slippage_bp, list_dates, first_day):
        self.env = Environment(Record(base=Record(start_date=date.fromisoformat(first_day), frequency="1d", round_price=True)), False)
        self.market = MarketData(list_dates)
        self.env.set_price_board(self.market)
        self.env.set_data_proxy(self.market)
        self.env.set_transaction_cost_decider(INSTRUMENT_TYPE.CS, CostModel(
            commission_multiplier=COMMISSION/0.0008, min_commission=MINIMUM_COMMISSION,
            tax_multiplier=1, pit_tax=False, event_bus=self.env.event_bus))
        self.slippage = slippage_bp/10000
        shared = dict(slippage_model="PriceRatioSlippage", slippage=self.slippage, price_limit=True,
                      volume_limit=False, volume_percent=1, inactive_limit=True)
        # Feed observed daily prices to the two official RQAlpha bar matchers. The explicit
        # price ratio scenario applies to both legs even when the reference is auction price.
        self.open_matcher = DefaultBarMatcher(self.env, Record(matching_type=MATCHING_TYPE.NEXT_BAR_OPEN, **shared))
        self.close_matcher = DefaultBarMatcher(self.env, Record(matching_type=MATCHING_TYPE.CURRENT_BAR_CLOSE, **shared))
        self.trades = []
        self.env.event_bus.add_listener(EVENT.TRADE, lambda event: self.trades.append(event.trade))

    def match(self, code, day, raw, side, account):
        buy = side == SIDE.BUY
        matcher = self.open_matcher if buy else self.close_matcher
        now = datetime.combine(date.fromisoformat(day), time(9,25) if buy else time(15))
        self.env.update_time(now, now)
        self.market.load(code, raw)
        qty = account.shares
        if buy:
            instrument = self.market.instrument_not_none(code)
            qty = instrument.round_lot
            if raw and raw["open"] > 0:
                lot = qty
                unit = min(raw["open"]*(1+self.slippage), self.market.up)
                limit = int((account.cash - MINIMUM_COMMISSION)/(unit*(1+TRANSFER)))
                if limit < instrument.min_order_quantity:
                    return None, "低于最小下单金额"
                step = instrument.order_step_size
                qty = lot + ((limit-lot)//step)*step
        before = len(self.trades)
        order = Order.__from_create__(code, qty, side, MarketOrder(), POSITION_EFFECT.OPEN if buy else POSITION_EFFECT.CLOSE)
        order.active()
        matcher.match(account, order, open_auction=False)
        if len(self.trades) == before:
            missing = raw is None
            inactive = not missing and raw["volume"] <= 0
            return None, "无日线或停牌" if missing else ("无成交量" if inactive else str(order.message or order.status))
        assert len(self.trades) == before+1
        fill = self.trades[-1]
        assert order.filled_quantity == qty == fill.last_quantity
        notional = fill.last_price * qty
        assert abs(fill.tax - (0 if buy else notional*STAMP_DUTY)) < 1e-8
        assert abs(fill.commission - max(MINIMUM_COMMISSION, notional*COMMISSION)) < 1e-8
        assert abs(fill.transaction_cost - fill.commission - fill.tax - notional*TRANSFER) < 1e-8
        if buy:
            account.cash -= notional + fill.transaction_cost
            assert account.cash >= -1e-8
            account.buy_day, account.shares = now.date(), qty
        return fill, ""


def stock_id(code):
    return code + (".XSHG" if code.startswith(("60","68")) else ".XSHE")


def check_matcher():
    e = Engine(5, {"600000": "1999-11-10"}, "2026-06-01")
    code = "600000.XSHG"
    sample = dict(reference=10., limit_rate=.1, open=11., close=10., volume=10000)
    assert e.match(code,"2026-06-01",sample,SIDE.BUY,IndependentLot())[0] is None
    assert e.match(code,"2026-06-01",{**sample, "open":10., "volume":0},SIDE.BUY,IndependentLot())[0] is None
    assert e.match(code,"2026-06-01",None,SIDE.BUY,IndependentLot())[0] is None
    a = IndependentLot()
    entry,_ = e.match(code,"2026-06-01",{**sample,"open":10.},SIDE.BUY,a)
    assert math.isclose(entry.last_price,10.005)
    assert e.match(code,"2026-06-02",{**sample,"close":9.},SIDE.SELL,a)[0] is None
    exit,_ = e.match(code,"2026-06-03",sample,SIDE.SELL,a)
    assert math.isclose(exit.last_price,9.995) and exit.commission == 5 and exit.tax > 0




def public_fill(day, fill):
    return {"date": day, "price": fill.last_price, "fees": fill.transaction_cost}


def limits(reference, rate):
    reference = cent(reference)
    return float(cent(reference * (1 - rate))), float(cent(reference * (1 + rate)))


def execution_bar(engine, code, day, raw, side, account, strict):
    if not raw:
        return None, f"{day} 缺少个股日线，等待补齐"
    reference = raw["reference"]
    if reference <= 0:
        return None, "缺少可核实的昨收价"
    low, high = limits(reference, Decimal("0.10"))
    price = raw["open"] if side == SIDE.BUY else raw["close"]
    if raw["high"] > high + 0.011 or raw["low"] < low - 0.011:
        if strict:
            return None, "日线超出主板常规限价，特殊交易日限价无法核实"
        return engine.match(code, day, {**raw, "limit_rate": 1.0}, side, account)
    if strict and day < ST_LIMIT_CHANGE:
        low_st, high_st = limits(reference, Decimal("0.05"))
        if raw["high"] <= high_st + 1e-7 and raw["low"] >= low_st - 1e-7:
            if (side == SIDE.BUY and price == high_st) or (side == SIDE.SELL and price == low_st):
                return None, "触及当时可能适用的 5% 限价，历史风险警示状态无法核实"
    fill, reason = engine.match(code, day, raw, side, account)
    if fill is None and raw["volume"] > 0:
        if side == SIDE.BUY and price >= high - 1e-7:
            reason = "开盘涨停"
        elif side == SIDE.SELL and price <= low + 1e-7:
            reason = "收盘跌停"
    return fill, reason


def apply_actions(events, day, account):
    dividend = 0.0
    for _, cash, _, bonus, _ in events.get(day, ()):
        dividend += account.shares * cash / 10
        # Shares credited in the holding interval are carried to liquidation. No cash
        # is committed for optional rights subscriptions.
        if bonus:
            account.shares = int(Decimal(str(account.shares * (1 + bonus / 10))).quantize(Decimal("1"), rounding=ROUND_HALF_UP))
    return dividend


def evaluate(data, source, bp, strict=True):
    calendar = source.sessions
    position = {day: i for i, day in enumerate(calendar)}
    engine = Engine(bp, source.list_dates, calendar[0])
    results = {}
    for signal in data["signals"]:
        day, code = signal["date"], signal["code"]
        index = position.get(day)
        if index is None:
            waiting = dict(status="pending", reason="等待通达信补齐交易日日线", quantity=None, plannedExit=None,
                           entry=None, exit=None, dividend=None, dividendTax=None, netReturn=None)
            results[f"{day}/{code}"] = {str(h): waiting for h in (2,3)}
            continue
        bars, actions = source.bars(code)
        account = IndependentLot()
        entry_day = calendar[index + 1] if index + 1 < len(calendar) else None
        code_rq = stock_id(code.split(".")[0])
        entry, reason = (execution_bar(engine, code_rq, entry_day, bars.get(entry_day), SIDE.BUY, account, strict)
                         if entry_day else (None, "等待次日开盘行情"))
        outcomes = {}
        for horizon in (2, 3):
            stop = index + horizon
            planned = calendar[stop] if stop < len(calendar) else None
            outcome = dict(status="pending", reason="等待退出日收盘行情", quantity=None, plannedExit=planned,
                           entry=None, exit=None, dividend=None, dividendTax=None, netReturn=None)
            outcomes[str(horizon)] = outcome
            if not entry:
                if entry_day is not None:
                    outcome["status"] = "buyRejected" if entry_day in bars else "quoteMissing"
                outcome["reason"] = reason
                continue
            buy_qty = entry.last_quantity
            outcome.update(quantity=buy_qty, entry=public_fill(entry_day, entry))
            if planned is None:
                continue
            account.shares = buy_qty
            blocked = []
            dividend = 0.0
            for i in range(index + 2, len(calendar)):
                sell_day = calendar[i]
                dividend += apply_actions(actions, sell_day, account)
                if i < stop:
                    continue
                exit, why = execution_bar(engine, code_rq, sell_day, bars.get(sell_day), SIDE.SELL, account, strict)
                if exit is None:
                    if sell_day not in bars:
                        outcome.update(status="quoteMissing", reason=why)
                        break
                    blocked.append(f"{sell_day} {why}")
                    continue
                held_from = date.fromisoformat(entry_day)
                held_until = date.fromisoformat(sell_day)
                tax_rate = 0.20 if held_until <= held_from + relativedelta(months=1) else (
                    0.10 if held_until <= held_from + relativedelta(years=1) else 0
                )
                tax = dividend * tax_rate
                cost = buy_qty * entry.last_price + entry.transaction_cost
                proceeds = account.shares * exit.last_price - exit.transaction_cost + dividend - tax
                outcome.update(status="delayed" if blocked else "filled", reason=" / ".join(blocked),
                               exit=public_fill(sell_day, exit), dividend=dividend, dividendTax=tax,
                               netReturn=(proceeds / cost - 1) * 100)
                if account.shares != buy_qty:
                    outcome["exitQuantity"] = account.shares
                break
            else:
                outcome.update(status="exitBlocked", reason=" / ".join(blocked))
        results[f"{day}/{code}"] = outcomes
        engine.trades.clear()
    return results


class Quotes:
    """Load a stock once, lazily. The benchmark file declares verified market sessions."""

    def __init__(self, root, skill, start, through):
        sys.path.insert(0, str(skill))
        import numpy as np
        from modules import tdx_local_client as tdx
        self.np, self.tdx = np, tdx
        self.client = tdx.TdxLocalClient(root)
        raw = self.client.raw_series("000001.SH")
        if raw is None:
            raise RuntimeError("无法读取通达信上证指数交易日历")
        self.sessions = [iso(day) for day in raw["date"] if start <= iso(day) <= through]
        self._start = int(start.replace("-", ""))
        self._through = int(through.replace("-", ""))
        self._cache = {}
        self.events = self.client._events()
        self.stocks = {row["ts_code"]: row for row in self.client.get_stock_list()}
        self.list_dates = {code.split(".")[0]: iso(row["list_date"])
                           for code, row in self.stocks.items() if row["list_date"]}

    def bars(self, code):
        if code in self._cache:
            return self._cache[code]
        raw = self.client.raw_series(code)
        if raw is None:
            return {}, {}
        dates = raw["date"]
        self.list_dates.setdefault(code.split(".")[0], iso(dates[0]))
        all_actions = self.events.get(self.tdx.to_symbol(code))
        by_day = defaultdict(list)
        if all_actions is not None:
            for event in all_actions:
                if self._start <= event[0] <= self._through:
                    by_day[iso(int(event[0]))].append(event)
        bars = {}
        # Compute the exchange reference from raw prior close and events through this
        # session. Future dividends never modify past limits or raw execution prices.
        for i in range(max(1,int(self.np.searchsorted(dates,self._start))),
                       int(self.np.searchsorted(dates,self._through,side="right"))):
            prev, session = dates[i-1:i+1]
            reference = raw["close"][i-1]
            if all_actions is not None:
                occurred = all_actions[(all_actions[:,0] > prev) & (all_actions[:,0] <= session)]
                if len(occurred):
                    a, b = self.tdx.tdx_qfq_coefficients(dates[i-1:i+1], occurred)
                    reference = a[0] * reference + b[0]
            bars[iso(session)] = {k: float(raw[k][i]) for k in ("open","high","low","close")}
            bars[iso(session)].update(volume=float(raw["volume_shares"][i]), reference=float(reference), limit_rate=0.10)
        self._cache[code] = (bars, by_day)
        return self._cache[code]


def iso(day):
    text = str(day).replace("-", "")
    return date.fromisoformat(text).isoformat()


def summarize(snapshot, outcomes):
    summary = {}
    for name in FORMULAS:
        group = [row for row in snapshot["signals"] if name in row["formulas"]]
        summary[name] = {}
        for horizon in ("2","3"):
            trades = [(row, outcomes[f"{row['date']}/{row['code']}"][horizon]) for row in group]
            settled = [(s, x) for s, x in trades if x["netReturn"] is not None]
            daily = defaultdict(list)
            for s, x in settled:
                daily[s["date"]].append(x["netReturn"])
            values = [x["netReturn"] for _, x in settled]
            paired = [s["returns"][horizon] for s, _ in settled if s["returns"][horizon] is not None]
            summary[name][horizon] = dict(signals=len(group), settled=len(settled), days=len(daily),
                perTrade=fmean(values) if values else None, perDay=fmean(fmean(xs) for xs in daily.values()) if daily else None,
                median=median(values) if values else None, winRate=sum(x>0 for x in values)/len(values)*100 if values else None,
                pairedRaw=fmean(paired) if paired else None, statuses=Counter(x["status"] for _,x in trades))
    return summary


def terms(bp):
    return dict(engine="RQAlpha",version=version("rqalpha"),budget=BUDGET,slippageBp=bp,
                commissionBp=COMMISSION*10000,minimumCommission=MINIMUM_COMMISSION)


def save_json(file, payload):
    """Readers see a complete previous or current snapshot, including after interruption."""
    file.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile("w", dir=file.parent, encoding="utf-8", delete=False) as stream:
        stage = Path(stream.name)
        try:
            json.dump(payload, stream, ensure_ascii=False, allow_nan=False, separators=(",",":"))
        except BaseException:
            stream.close()
            stage.unlink(missing_ok=True)
            raise
    try:
        stage.replace(file)
    finally:
        stage.unlink(missing_ok=True)


def historical(args):
    original = args.source.read_bytes()
    snapshot = json.loads(original)
    data = Quotes(args.tdx, args.skill, snapshot["sessions"][0], snapshot["sessions"][-1])
    if data.sessions != snapshot["sessions"]:
        raise ValueError(f"日历不一致：snapshot={len(snapshot['sessions'])} local={len(data.sessions)}")
    check_matcher()
    engine_results = evaluate(snapshot, data, SLIPPAGE_BP)
    assert len(engine_results)==len(snapshot["signals"])
    save_json(args.output, dict(version=1,sourceSha256=hashlib.sha256(original).hexdigest(),
        terms=terms(SLIPPAGE_BP),outcomes=engine_results))
    stats = {"baseline": summarize(snapshot,engine_results)}
    if args.sensitivity:
        stats["slippage0"] = summarize(snapshot, evaluate(snapshot, data, 0))
        stats["slippage10"] = summarize(snapshot, evaluate(snapshot, data, 10))
        stats["regularLimitOnly"] = summarize(snapshot, evaluate(snapshot, data, SLIPPAGE_BP, strict=False))
        midpoint = snapshot["sessions"][125]
        for segment in ("firstHalf","lastHalf"):
            sliced = {**snapshot,"signals":[s for s in snapshot["signals"] if (s["date"] < midpoint)==(segment=="firstHalf")]}
            stats[segment] = summarize(sliced, engine_results)
    stats["uniqueStatuses"] = dict(Counter(x["status"] for row in engine_results.values() for x in row.values()))
    stats["uniqueReasons"] = dict(Counter(x["reason"] for row in engine_results.values() for x in row.values() if x["reason"]))
    stats["shareActions"] = sum("exitQuantity" in x for row in engine_results.values() for x in row.values())
    save_json(args.output.with_name("summary.json"), stats)
    print(json.dumps(stats["baseline"],ensure_ascii=False))
    print("Unique statuses:", stats["uniqueStatuses"], "share actions:", stats["shareActions"])


def refresh_daily(args):
    replay = args.reports / "replay"
    base = replay / "formula-250.json"
    if not base.exists():
        return
    immutable = base.read_bytes()
    digest = hashlib.sha256(immutable).hexdigest()
    snapshot = json.loads(immutable)
    baseline = json.loads((replay/"formula-250-rqalpha.json").read_text(encoding="utf-8"))
    if baseline["sourceSha256"] != digest or baseline["terms"] != terms(SLIPPAGE_BP):
        raise ValueError("250日回放与模拟快照不匹配")
    target = replay/"formula-daily-v2.json"
    previous_file = target if target.exists() else replay/"formula-daily.json"
    previous = {}
    if previous_file.exists():
        previous = json.loads(previous_file.read_text(encoding="utf-8"))
        if previous.get("sourceSha256") != digest:
            previous = {}
    groups = {g["date"]: deepcopy(g) for g in previous.get("days", [])}
    now = datetime.now(timezone(timedelta(hours=8)))
    today = now.date()
    closed = today if now.time() >= time(15,10) else today - timedelta(days=1)
    for file in sorted((args.reports/"data").glob("????-??-??.json")):
        if snapshot["sessions"][-1] < file.stem <= closed.isoformat():
            report = read_published(file, FORMULAS)
            if report is not None:
                groups[report["date"]] = report
    days = [groups[day] for day in sorted(groups)]
    data = Quotes(args.tdx,args.skill,snapshot["sessions"][0],closed.isoformat())
    cut = len(snapshot["sessions"])
    if data.sessions[:cut] != snapshot["sessions"]:
        raise ValueError("本机交易日历与250日回放不一致")
    prior_sessions = previous.get("quoteSessions", [])
    if data.sessions[cut:cut+len(prior_sessions)] != prior_sessions:
        raise ValueError("本机交易日历回退，保留上次回放")
    pos = {day:i for i,day in enumerate(data.sessions)}
    historical = baseline_open_rows(snapshot,baseline["outcomes"])
    new_rows = [row for group in days for row in group["signals"]]
    for row in historical + new_rows:
        # Historical rows carry the old metrics as fallback when the quote window has not advanced far enough.
        add_quote_stats(data,row,pos,iso)
    updated = evaluate({"signals":historical+new_rows},data,SLIPPAGE_BP)
    updates = {}
    for row in historical:
        key = f"{row['date']}/{row['code']}"
        old = baseline["outcomes"][key]
        updates[key] = {str(h):{"execution":updated[key][str(h)],"rawReturn":row["returns"][str(h)]}
                        for h in (2,3) if needs_resettlement(old[str(h)])}
    for row in new_rows:
        row["executions"] = updated[f"{row['date']}/{row['code']}"]
    payload = dict(version=2,sourceSha256=digest,quoteSessions=data.sessions[cut:],days=days,updates=updates)
    if previous != payload:
        save_json(target,payload)
    observation = freeze_gold_observation(replay, groups, data.sessions)
    if observation is not None:
        file, old, record = observation
        extra = []
        for day in record["days"]:
            for stock in day["candidates"] or []:
                key = f"{day['date']}/{stock['code']}"
                if key not in updated:
                    extra.append(dict(date=day["date"], code=stock["code"]))
        if extra:
            updated.update(evaluate({"signals": extra}, data, SLIPPAGE_BP))
        complete_gold_observation(record, updated, data.sessions, terms(SLIPPAGE_BP))
        if old != record:
            save_json(file, record)
    print(f"公式历史回放：日报 {len(days)} 日、{len(new_rows)} 条，行情截至 {data.sessions[-1]}")


def cli():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--tdx", required=True, type=Path)
    parser.add_argument("--skill", required=True, type=Path)
    sub=parser.add_subparsers(dest="mode",required=True)
    batch=sub.add_parser("historical")
    batch.add_argument("source",type=Path)
    batch.add_argument("output",type=Path)
    batch.add_argument("--sensitivity",action="store_true")
    batch.set_defaults(run=historical)
    daily=sub.add_parser("daily")
    daily.add_argument("reports",type=Path)
    daily.set_defaults(run=refresh_daily)
    args=parser.parse_args()
    args.run(args)


if __name__ == "__main__":
    cli()
