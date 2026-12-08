import json
import tempfile
import unittest
from pathlib import Path

from daily_archive import baseline_open_rows
from gold_observation import complete, freeze
from replay import evaluate


class TradingWeek:
    sessions = ["2026-11-16", "2026-11-17", "2026-11-18", "2026-11-19"]
    list_dates = {"600000": "1999-11-10"}

    def __init__(self):
        self.quotes = {day: dict(open=60, close=62, high=62, low=59, reference=60,
                                volume=100000, limit_rate=0.10) for day in self.sessions}

    def bars(self, _stock):
        return self.quotes, {}


class SettlementTest(unittest.TestCase):
    def test_missing_entry_and_exit_require_quotes_before_settlement(self):
        market = TradingWeek()
        signal = dict(date=market.sessions[0], code="600000.SH")
        snapshot = {"signals": [signal]}
        key = "2026-11-16/600000.SH"
        def trade():
            return evaluate(snapshot, market, 5)[key]["2"]

        entry = market.quotes.pop(market.sessions[1])
        self.assertEqual(trade()["status"], "quoteMissing")
        market.quotes[market.sessions[1]] = {**entry, "volume": 0}
        self.assertEqual(trade()["status"], "buyRejected")
        market.quotes[market.sessions[1]] = entry
        planned = market.quotes.pop(market.sessions[2])
        missing = trade()
        self.assertEqual(missing["status"], "quoteMissing")
        self.assertIsNone(missing["exit"])
        market.quotes[market.sessions[2]] = planned
        settled = trade()
        self.assertEqual(settled["status"], "filled")
        self.assertEqual(settled["exit"]["date"], market.sessions[2])
        prior = {"2": {"status": "buyRejected", "reason": "无日线或停牌"}}
        self.assertEqual(baseline_open_rows(snapshot, {key: prior}), [signal])

    def test_cash_balance_and_missing_peer_in_frozen_cohort(self):
        market = TradingWeek()
        signals = [{"date":market.sessions[0], "code":"600000.SH"}]
        ledger = evaluate({"signals":signals}, market, 5)
        executions = ledger["2026-11-16/600000.SH"]
        ledger["2026-11-16/600001.SH"] = {h: {"status":"quoteMissing", "reason":"缺少日线"} for h in executions}
        day = dict(date=market.sessions[0], state="ranked", candidates=[{"code":"600000.SH"}, {"code":"600001.SH"}])
        record = {"target":1, "days":[day]}
        complete(record, ledger, market.sessions, {"budget":10000})
        for h, ex in executions.items():
            net_cash = ex["quantity"] * (ex["exit"]["price"] - ex["entry"]["price"]) - ex["entry"]["fees"] - ex["exit"]["fees"]
            self.assertAlmostEqual(day["outcomes"][h]["top"], net_cash / 100)
            self.assertIsNone(day["outcomes"][h]["all"])
        self.assertFalse(record["closed"])
        for ex in ledger["2026-11-16/600001.SH"].values():
            ex.update(status="buyRejected", reason="已核实无成交量")
        complete(record, ledger, market.sessions, {"budget":10000})
        self.assertTrue(record["closed"])
        for h in executions:
            self.assertEqual(day["outcomes"][h]["all"],day["outcomes"][h]["top"]/2)

    def test_closed_legacy_file_keeps_frozen_cohorts_during_migration(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            cfg = dict(version=1, after="2026-11-15")
            (directory / "gold-top1-config.json").write_text(json.dumps(cfg))
            rows = [{"date":"2026-11-16","state":"noSignal","candidates":[]}]
            prior = {**cfg, "closed":True, "target":20, "start":rows[0]["date"], "days":rows}
            path = directory / "gold-top1.json"
            path.write_text(json.dumps(prior))
            dest, old, new = freeze(directory, {}, [])
            self.assertEqual(dest.name, "gold-top1-v2.json")
            self.assertEqual(old, prior)
            self.assertEqual(new["days"],rows)
            self.assertEqual(new["version"],2)
            dest.write_text(json.dumps({**new,"closed":False}))
            self.assertEqual(freeze(directory, {}, [])[2]["days"],rows)
            dest.write_text(json.dumps(new))
            self.assertIsNone(freeze(directory, {}, []))
            self.assertEqual(json.loads(path.read_text()),prior)

    def test_open_observation_strips_dropped_candidates_from_historical_cohorts(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            cfg = dict(version=1, after="2026-11-22")
            (directory / "gold-top1-config.json").write_text(json.dumps(cfg))
            prior = {
                "version": 2,
                "after": "2026-11-22",
                "start": "2026-12-07",
                "target": 20,
                "closed": False,
                "days": [{
                    "date": "2026-12-07",
                    "state": "ranked",
                    "candidates": [
                        {"code": "600256.SH", "name": "广汇能源", "reportStatus": "dropped", "amount": 1090056270.0},
                        {"code": "603708.SH", "name": "家家悦", "reportStatus": "kept", "amount": 488787852.0},
                    ],
                }],
            }
            (directory / "gold-top1-v2.json").write_text(json.dumps(prior), encoding="utf-8")
            _, _, updated = freeze(directory, {}, ["2026-12-07"])
            self.assertEqual(
                updated["days"][0]["candidates"],
                [{"code": "603708.SH", "name": "家家悦", "reportStatus": "kept", "amount": 488787852.0}],
            )


if __name__ == "__main__":
    unittest.main()
