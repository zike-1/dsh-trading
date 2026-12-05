/**
 * 策略视图增强测试：验证 A 股选中标的联动、默认收起已删内置卡、750 根批量回测与过往交易详情跳图。
 *
 * @vitest-environment jsdom
 */
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, waitFor } from '@testing-library/react'
import { buildEnrichedTrades, StrategyView } from '../src/client/StrategyView.tsx'
import { zh } from '../src/client/locales.ts'
import type { StrategyLocaleKey } from '../src/client/contract.ts'
import type { BacktestResult, Kline } from '@dshtrading/strategies'

vi.mock('lightweight-charts', () => ({
  ColorType: { Solid: 'solid' },
  AreaSeries: 'AreaSeries',
  createChart: () => ({
    addSeries: () => ({ setData: () => {} }),
    timeScale: () => ({ fitContent: () => {} }),
    applyOptions: () => {},
    remove: () => {},
  }),
}))

const t = (key: StrategyLocaleKey, params?: Record<string, unknown>): string => {
  let tpl: string = zh[key] ?? key
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      tpl = tpl.replaceAll(`{${k}}`, String(v))
    }
  }
  return tpl
}

describe('策略回测过往交易详情与A股联动', () => {
  it('用户查看单笔交易详情时可看到信号日、买入触发依据与期间最高浮盈最大浮亏', () => {
    // Given 一段触发入场并在数日后离场的 A 股日线与回测结果。
    const dayMs = 86_400_000
    const base = Date.parse('2026-11-10T01:30:00Z')
    const bars: Kline[] = [
      { openTime: base, open: 10, high: 10.2, low: 9.8, close: 9.9, volume: 1000 },
      { openTime: base + dayMs, open: 10.0, high: 11.0, low: 9.5, close: 10.8, volume: 1200 },
      { openTime: base + 2 * dayMs, open: 10.8, high: 11.5, low: 10.4, close: 10.6, volume: 900 },
      { openTime: base + 3 * dayMs, open: 10.5, high: 10.7, low: 10.2, close: 10.4, volume: 800 },
    ]
    const backtest: BacktestResult = {
      signals: [
        { index: 0, time: bars[0]!.openTime, action: 'entry', price: 9.9, reason: 'J=8.5<=13 超跌低吸' },
        { index: 2, time: bars[2]!.openTime, action: 'exit', price: 10.6, reason: '到达短线持有周期止盈' },
      ],
      trades: [
        {
          entryIndex: 1,
          entryTime: bars[1]!.openTime,
          entryPrice: 10.0,
          exitIndex: 3,
          exitTime: bars[3]!.openTime,
          exitPrice: 10.5,
          returnPercent: 4.8,
          profit: 4800,
          holdingBars: 2,
          exitReason: '到达短线持有周期止盈',
        },
      ],
      equity: [],
      metrics: { totalReturn: 4.8, cagr: 12, maxDrawdown: -5, sharpe: 1.5, winRate: 100, profitFactor: Infinity, tradeCount: 1, exposure: 50 },
      initialCapital: 100_000,
      finalCapital: 104_800,
    }

    // When 提取增强交易详情。
    const rows = buildEnrichedTrades(bars, backtest, { market: 'cn', symbol: '600519.SH', name: '贵州茅台' })

    // Then 信号日、买入触发依据与期间最高浮盈(+15%)/最大浮亏(-5%)均准确生成。
    expect(rows).toHaveLength(1)
    expect(rows[0]!.signalDate).toBe('2026-11-10')
    expect(rows[0]!.entryDate).toBe('2026-11-11')
    expect(rows[0]!.exitDate).toBe('2026-11-13')
    expect(rows[0]!.entryReason).toBe('J=8.5<=13 超跌低吸')
    expect(rows[0]!.maxFavorablePct).toBeCloseTo(15.0, 2)
    expect(rows[0]!.maxAdversePct).toBeCloseTo(-5.0, 2)
  })

  it('用户打开策略页时默认收起已删内置灰卡并自动对当前选中A股拉取750根日线回测及跳图', async () => {
    // Given 当前工作台选中 A 股 000791.SZ 且内置策略已被墓碑隐藏。
    localStorage.clear()
    const dayMs = 86_400_000
    const start = Date.parse('2026-06-01T01:30:00Z')
    const sampleBars: Kline[] = Array.from({ length: 40 }, (_, i) => ({
      openTime: start + i * dayMs,
      open: i < 20 ? 10 : 12,
      high: i < 20 ? 10.2 : 12.6,
      low: i < 20 ? 9.8 : 11.8,
      close: i < 20 ? 10 : (i < 30 ? 12.5 : 9.2),
      volume: 1000,
    }))
    const fetchKlines = vi.fn().mockResolvedValue(sampleBars)
    const focusChartOnTrade = vi.fn()

    // When 挂载策略视图（仅保留 donchian-breakout，删除其余 5 个内置策略）。
    const { container, getByText, queryByText } = render(
      <StrategyView
        t={t}
        useSelection={(sel) => sel({ instrument: { market: 'cn', symbol: '000791.SZ', name: '甘肃能源' } })}
        bridge={{
          fetchKlines,
          fetchCustomStrategies: async () => [],
          fetchSymbols: async () => [],
          subscribeTradingEvents: () => () => {},
          saveCustomStrategy: async () => ({ ok: true }),
          deleteCustomStrategy: async () => true,
          resetStrategy: async () => ({ ok: true, changed: true }),
          fetchStrategyTombstones: async () => ['rsi-reversion', 'ema-crossover', 'bollinger-reversion', 'sma-baseline', 'momentum-12m'],
          focusChartOnTrade,
        }}
      />,
    )

    // Then 自动按 000791.SZ 拉取 750 根日线，默认隐藏已删卡片，点击看K线可跳回行情图定位。
    await waitFor(() => {
      expect(fetchKlines).toHaveBeenCalledWith('cn', '000791.SZ', '1d', 750)
    })
    expect(container.querySelectorAll('[data-deleted="true"]').length).toBe(0)
    expect(getByText('已隐藏内置 (5)')).toBeTruthy()
    expect(queryByText('BTCUSDT')).toBeNull()

    await waitFor(() => {
      expect(getByText('看K线')).toBeTruthy()
    })
    fireEvent.click(getByText('看K线'))
    expect(focusChartOnTrade).toHaveBeenCalledTimes(1)
    expect(focusChartOnTrade.mock.calls[0]![0]).toMatchObject({
      market: 'cn',
      symbol: '000791.SZ',
      name: '甘肃能源',
    })
  })
})
