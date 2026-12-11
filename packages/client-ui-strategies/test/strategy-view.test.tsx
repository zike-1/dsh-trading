/**
 * 策略视图增强测试：验证 A 股选中标的联动、默认收起已删内置卡、750 根批量回测与过往交易详情跳图。
 *
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { buildEnrichedTrades, computeBatchAntiIllusionStats, StrategyView } from '../src/client/StrategyView.tsx'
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
  afterEach(() => {
    cleanup()
  })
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

  it('用户切换到选股策略时默认按沪深主板过滤A股名册，点击看K线同步右侧面板，且切回策略页无需重新选股', async () => {
    // Given 本地名册同时含沪市主板 600519.SH、002242.SZ 与创业板 300750.SZ，且股价持续走高满足均线多头排列。
    localStorage.clear()
    const dayMs = 86_400_000
    const start = Date.parse('2026-03-01T01:30:00Z')
    const bullBars: Kline[] = Array.from({ length: 140 }, (_, i) => ({
      openTime: start + i * dayMs,
      open: 10 + i * 0.2,
      high: 10.3 + i * 0.2,
      low: 9.9 + i * 0.2,
      close: 10.2 + i * 0.2,
      volume: 2000,
    }))
    const fetchKlines = vi.fn().mockResolvedValue(bullBars)
    const fetchSymbols = vi.fn().mockResolvedValue([
      { symbol: '002242.SZ', name: '九阳股份' },
      { symbol: '600519.SH', name: '贵州茅台' },
      { symbol: '300750.SZ', name: '宁德时代' },
    ])
    const focusChartOnTrade = vi.fn()
    const publishStrategyResults = vi.fn()

    // When 用户切到选股策略并点击运行选股。
    const firstMount = render(
      <StrategyView
        t={t}
        useSelection={(sel) => sel({ instrument: { market: 'cn', symbol: '600519.SH', name: '贵州茅台' } })}
        bridge={{
          fetchKlines,
          fetchCustomStrategies: async () => [],
          fetchSymbols,
          subscribeTradingEvents: () => () => {},
          focusChartOnTrade,
          publishStrategyResults,
        }}
      />,
    )
    fireEvent.click(firstMount.getByText('选股策略'))
    fireEvent.click(firstMount.getByText('运行选股'))

    // Then 仅扫描沪深主板（剔除 300750.SZ），点击看K线同时把完整选股列表推送到右侧面板并自动展开。
    await waitFor(() => {
      expect(firstMount.getByText('贵州茅台')).toBeTruthy()
      expect(firstMount.getByText('九阳股份')).toBeTruthy()
    })
    expect(firstMount.queryByText('宁德时代')).toBeNull()
    const jumpButtons = firstMount.getAllByText('看K线')
    fireEvent.click(jumpButtons[0]!)
    expect(publishStrategyResults).toHaveBeenLastCalledWith(
      expect.objectContaining({
        kind: 'screener',
        items: expect.arrayContaining([
          expect.objectContaining({ symbol: '002242.SZ', name: '九阳股份' }),
          expect.objectContaining({ symbol: '600519.SH', name: '贵州茅台' }),
        ]),
      }),
      { openPanel: true, activeKey: '002242.SZ' },
    )
    expect(focusChartOnTrade).toHaveBeenCalledWith(expect.objectContaining({
      market: 'cn',
      symbol: '002242.SZ',
      name: '九阳股份',
    }))

    // When 模拟切去中栏「行情」看图卸载 StrategyView，再重新点开「策略」页。
    firstMount.unmount()
    fetchSymbols.mockClear()
    fetchKlines.mockClear()

    const remount = render(
      <StrategyView
        t={t}
        useSelection={(sel) => sel({ instrument: { market: 'cn', symbol: '002242.SZ', name: '九阳股份' } })}
        bridge={{
          fetchKlines,
          fetchCustomStrategies: async () => [],
          fetchSymbols,
          subscribeTradingEvents: () => () => {},
          focusChartOnTrade,
          publishStrategyResults,
        }}
      />,
    )

    // Then 直接恢复上次选股策略页及已选出的九阳股份与贵州茅台，不重新发起任何名册或 K 线扫描请求。
    expect(remount.getByText('九阳股份')).toBeTruthy()
    expect(remount.getByText('贵州茅台')).toBeTruthy()
    expect(fetchSymbols).not.toHaveBeenCalled()
    expect(fetchKlines).not.toHaveBeenCalled()
  })

  it('用户当前在图表上选中美股NVDA或港股时切到选股策略运行选股，仍自动扫描A股名册而不报未提供标的全集', async () => {
    // Given 当前选中标的为美股 NVDA（us 数据源无标的全集返回空数组，cn 返回 A 股名册）。
    localStorage.clear()
    const dayMs = 86_400_000
    const start = Date.parse('2026-03-01T01:30:00Z')
    const bullBars: Kline[] = Array.from({ length: 140 }, (_, i) => ({
      openTime: start + i * dayMs,
      open: 10 + i * 0.2,
      high: 10.3 + i * 0.2,
      low: 9.9 + i * 0.2,
      close: 10.2 + i * 0.2,
      volume: 2000,
    }))
    const fetchKlines = vi.fn().mockResolvedValue(bullBars)
    const fetchSymbols = vi.fn(async (mkt: string) => {
      if (mkt === 'cn') {
        return [{ symbol: '600900.SH', name: '长江电力' }]
      }
      return []
    })

    // When 用户在选中 NVDA 的状态下打开选股策略并点击运行选股。
    const { getByText, queryByText } = render(
      <StrategyView
        t={t}
        useSelection={(sel) => sel({ instrument: { market: 'us', symbol: 'NVDA', name: '英伟达' } })}
        bridge={{
          fetchKlines,
          fetchCustomStrategies: async () => [],
          fetchSymbols,
          subscribeTradingEvents: () => () => {},
        }}
      />,
    )
    fireEvent.click(getByText('选股策略'))
    expect(getByText('沪深主板')).toBeTruthy()
    fireEvent.click(getByText('运行选股'))

    // Then 选股器直接请求 cn 名册并命中长江电力，不请求 us 名册也不报「当前数据源未提供标的全集」。
    await waitFor(() => {
      expect(getByText('长江电力')).toBeTruthy()
    })
    expect(fetchSymbols).toHaveBeenCalledWith('cn')
    expect(fetchSymbols).not.toHaveBeenCalledWith('us')
    expect(queryByText(/当前数据源未提供标的全集/)).toBeNull()
  })

  it('computeBatchAntiIllusionStats 准确计算等权池超额、平均持仓天数与剔除最佳1个入场日后的稳健均收益', () => {
    const closedRows = [
      {
        key: 'a1', status: 'closed' as const, market: 'cn', symbol: '600519.SH',
        signalDate: '2026-11-26', entryDate: '2026-11-27', entryPrice: 100, exitDate: '2026-12-01', exitPrice: 110,
        holdingBars: 4, entryReason: 'B1', maxFavorablePct: 11, maxAdversePct: -1, returnPercent: 10.0, exitReason: '止盈', sortTime: 1,
      },
      {
        key: 'b1', status: 'closed' as const, market: 'cn', symbol: '000001.SZ',
        signalDate: '2026-12-01', entryDate: '2026-12-02', entryPrice: 10, exitDate: '2026-12-06', exitPrice: 9.8,
        holdingBars: 4, entryReason: 'B1', maxFavorablePct: 1, maxAdversePct: -3, returnPercent: -2.0, exitReason: '止损', sortTime: 2,
      },
    ]
    const closesBySymbolDate = new Map<string, Map<string, number>>([
      ['600519.SH', new Map([['2026-11-27', 100], ['2026-12-01', 105], ['2026-12-02', 105], ['2026-12-06', 105]])],
      ['000001.SZ', new Map([['2026-11-27', 10], ['2026-12-01', 10.5], ['2026-12-02', 10], ['2026-12-06', 10]])],
    ])
    const stats = computeBatchAntiIllusionStats(closedRows, closesBySymbolDate)
    // 11-27->12-01 池等权涨幅 +5%，超额 +5%；12-02->12-06 池等权 0%，超额 -2%；均超额 +1.5%
    expect(stats.avgExcessReturn).toBeCloseTo(1.5, 2)
    expect(stats.avgHoldingBars).toBe(4)
    // 剔除最佳入场日 2026-11-27(+10%) 后，仅剩 2026-12-02(-2%)
    expect(stats.exBestDayAvgReturn).toBeCloseTo(-2.0, 2)
  })
})
