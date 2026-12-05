/**
 * 渲染冒烟（issue #54 评审遗留基建）：把 QuoteStage 与衍生品组件真正 mount 进 jsdom，
 * 拦住「构建与逻辑单测全绿、一渲染就崩」的回归——2026-09-03 实证：viewTab 声明
 * 顺序 TDZ（Cannot access 'stageTab' before initialization）炸掉整个中栏 slot，
 * tsdown 构建与 790 条逻辑测试均未发现，靠 live 验证才捕获。
 *
 * 覆盖：
 * - QuoteStage 在 crypto/us 两种市场下渲染不抛错；衍生品页签仅 crypto 出现；
 *   基本面页签仅非 crypto 出现（加密资产无标准财报，2026-09-04）；
 * - DerivativesStage 全量数据渲染（基差/倒计时/24h 变化/历史 sparkline 标签）与
 *   「历史不可用」降级提示；
 * - DerivativesPane 格子点击 → onOpenStage（纯展示，无发送入口）。
 *
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor, act } from '@testing-library/react'
import type { DerivativesData, DerivativesHistory, Kline, MarketInfo } from '../src/client/types.ts'

/** 图表每帧实际收到的序列（五日级别的合流判定从这里读）。 */
const chart = vi.hoisted(() => ({ frames: [] as readonly Kline[][] }))

// TvChart 依赖 lightweight-charts（canvas 族 API 在 jsdom 不可用）：冒烟只关心
// QuoteStage 自身的渲染与交互编排，图表区以桩替代（顺带记录喂进来的 bars）。
vi.mock('../src/client/TvChart.tsx', () => ({
  TvChart: (props: { bars?: readonly Kline[] }) => { chart.frames.push(props.bars ?? []); return null },
  toBar: (k: unknown) => k,
}))

import { presetDefinitions } from '@dshtrading/indicators'
import { indicators } from '../src/client/indicator-registry.ts'
import { publishMarketProviders } from '../src/client/market-providers.ts'
import { QuoteStage } from '../src/client/QuoteStage.tsx'
import { DerivativesStage } from '../src/client/DerivativesStage.tsx'
import { DerivativesPane } from '../src/client/DerivativesPane.tsx'
import type { SelectionState } from '../src/client/store.ts'
import type { ChartState } from '../src/client/chart-state.ts'
import type { MarketLocaleKey } from '../src/client/contract.ts'

/** key 直出翻译（断言用 key 而非文案，与词典解耦）。 */
const t = (key: MarketLocaleKey): string => key

beforeEach(() => {
  // 断网桩：桥请求一律 500，各轮询走既有 catch/降级路径（静默不炸）。
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('{}', { status: 500 }))))
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function quoteStageProps(
  market: 'crypto' | 'us' | 'cn' | 'hk' | 'global',
  instrument?: { symbol: string; assetClass?: 'crypto' | 'equity' | 'commodity' | 'index' },
  instances: ChartState['instances'] = [],
  /** 适用范围写入记录器（手动收集，测试棘轮禁用 vi.* 通用 mock）。 */
  scopeWrites: Array<{ id: string; market: string; scope: unknown }> = [],
) {
  const selection: SelectionState = {
    instrument: {
      market,
      symbol: instrument?.symbol ?? (market === 'crypto' ? 'HYPEUSDT' : 'AAPL'),
      ...(instrument?.assetClass !== undefined ? { assetClass: instrument.assetClass } : {}),
    },
  }
  const chart: ChartState = { instances }
  return {
    t,
    useSelection: <T,>(sel: (state: SelectionState) => T): T => sel(selection),
    useChart: <T,>(sel: (state: ChartState) => T): T => sel(chart),
    toggleIndicator: () => {},
    setIndicatorParams: () => {},
    setIndicatorVisible: () => {},
    setIndicatorScope: (id: string, market: string, scope: unknown) => { scopeWrites.push({ id, market, scope }) },
    removeIndicator: () => {},
    deleteIndicator: async () => true,
  }
}

const SNAPSHOT: DerivativesData = {
  symbol: 'HYPEUSDT-SWAP',
  source: 'okx',
  openInterest: 1399900,
  openInterestValue: 115000000,
  fundingRate: 0.00015,
  nextFundingTime: Date.now() + 3600_000,
  markPrice: 82.26,
  indexPrice: 82.31,
  longShortRatio: 1.17,
  takerBuySellRatio: 0.32,
  timestamp: Date.now(),
}

const HISTORY: DerivativesHistory = {
  symbol: 'HYPEUSDT-SWAP',
  source: 'okx',
  fundingRates: [
    { time: Date.now() - 2 * 86400_000, value: 0.0001 },
    { time: Date.now() - 86400_000, value: 0.0002 },
  ],
  openInterest: [
    { time: Date.now() - 2 * 86400_000, value: 100 },
    { time: Date.now() - 86400_000, value: 110 },
  ],
}

describe('QuoteStage 渲染冒烟（TDZ 网）', () => {
  it('用户在港股日线切换股票，诊断只收到本股票主图的日线和香港交易日', async () => {
    // Given 两只股票采用不同价格，日线时间戳为香港零点。
    const requests: { codes: string[]; diagnosis?: boolean; chartDate?: string; chartSnapshot?: { symbol: string; bars: { close: number; date: string }[] } }[] = []
    const stamp = Date.parse('2026-11-20T00:00:00+08:00')
    const original = globalThis.fetch
    globalThis.fetch = async (input, options) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname.endsWith('/zt/review')) {
        requests.push(JSON.parse(String(options?.body)))
        return Response.json({ ok: true, available: false, reason: 'test' })
      }
      if (url.pathname.endsWith('/klines')) {
        const price = url.searchParams.get('symbol') === '00700.HK' ? 344 : 66.5
        return Response.json({ provider: 'tencent', klines: [{ openTime: stamp, closeTime: stamp + 86_399_999,
          open: price, high: price, low: price, close: price, volume: 1000 }] })
      }
      return Response.json({ tickers: {}, markets: [] })
    }
    try {
      // When 在腾讯上打开卡片，再保持卡片打开切到美团。
      const stage = render(<QuoteStage {...quoteStageProps('hk', { symbol: '00700.HK' })} />)
      fireEvent.click(stage.getByRole('button', { name: 'zt.diagnose' }))
      await waitFor(() => { expect(requests.some(r => r.chartSnapshot?.symbol === '00700.HK')).toBe(true) })
      stage.rerender(<QuoteStage {...quoteStageProps('hk', { symbol: '03690.HK' })} />)
      await waitFor(() => { expect(requests.some(r => r.chartSnapshot?.symbol === '03690.HK')).toBe(true) })
      // Then 每个快照均来自对应股票，并按交易日 11/20 送入盘中诊断入口。
      for (const req of requests.filter(r => r.chartSnapshot)) {
        expect(req.diagnosis).toBe(true)
        expect(req.codes).toEqual([req.chartSnapshot!.symbol])
        expect(req.chartDate).toBe('2026-11-20')
        expect(req.chartSnapshot!.bars[0]).toMatchObject({ date: req.chartDate, close: req.codes[0] === '00700.HK' ? 344 : 66.5 })
      }
    } finally {
      globalThis.fetch = original
    }
  })

  it('用户切股后才收到旧报价 → 新股票的名称和报价仍来自新请求', async () => {
    // Given 第一只股票的请求在途中，第二只股票的行情先返回。
    const original = globalThis.fetch
    let release = (): void => {}
    const held = new Promise<void>(resolve => { release = resolve })
    globalThis.fetch = async (input) => {
      const url = new URL(String(input), 'http://localhost')
      const symbol = url.searchParams.get('symbols')
      if (!url.pathname.endsWith('/tickers') || (symbol !== 'FIRST' && symbol !== 'SECOND')) {
        return new Response(JSON.stringify({ tickers: {}, klines: [], markets: [] }))
      }
      if (symbol === 'FIRST') await held
      return new Response(JSON.stringify({ tickers: { [symbol]: {
        ok: true, ticker: { symbol, name: symbol + ' quotation', price: symbol === 'FIRST' ? 99 : 21, timestamp: 1 },
      } } }))
    }
    try {
      const view = render(<QuoteStage {...quoteStageProps('us', { symbol: 'FIRST' })} />)
      // When 同一组件切股，旧请求随后落地。
      view.rerender(<QuoteStage {...quoteStageProps('us', { symbol: 'SECOND' })} />)
      await act(async () => {})
      expect(view.container.textContent).toContain('SECOND quotation')
      await act(async () => { release(); await held })

      // Then 旧快照不能覆盖新股票表头。
      expect(view.container.textContent).toContain('SECOND quotation')
      expect(view.container.textContent).not.toContain('FIRST quotation')
    } finally {
      release()
      globalThis.fetch = original
    }
  })
  it('crypto 标的：渲染不抛错，衍生品页签存在且可切换', () => {
    const { container, getByText, queryByText } = render(<QuoteStage {...quoteStageProps('crypto')} />)
    // 报价头与页签行渲染（t 直出 key）
    expect(container.textContent).toContain('HYPEUSDT')
    const tab = getByText('quote.tab.derivatives')
    expect(tab).toBeTruthy()
    fireEvent.click(tab)
    // 切到衍生品页签：无数据时显示空态而不是崩溃
    expect(container.querySelector('[data-dshtrading-derivatives-stage]')).toBeTruthy()
    expect(queryByText('quote.tab.chart')).toBeTruthy()
  })

  it('us 标的：衍生品页签不渲染（crypto 专属）', () => {
    const { queryByText, container } = render(<QuoteStage {...quoteStageProps('us')} />)
    expect(queryByText('quote.tab.derivatives')).toBeNull()
    expect(container.textContent).toContain('AAPL')
  })

  it('crypto 标的：基本面页签不渲染（加密资产无标准财报，2026-09-04）', () => {
    const { queryByText, container } = render(<QuoteStage {...quoteStageProps('crypto')} />)
    expect(queryByText('quote.tab.fundamentals')).toBeNull()
    expect(container.textContent).toContain('HYPEUSDT')
  })

  it('us 标的：基本面页签存在且可切换到基本面工作台', async () => {
    const { getByText, container } = render(<QuoteStage {...quoteStageProps('us')} />)
    fireEvent.click(getByText('quote.tab.fundamentals'))
    // 桥请求被断网桩 500 → 挂载 spinner → 降级渲染工作台根节点，不崩溃
    await waitFor(() => {
      expect(container.querySelector('[data-dshtrading-fundamentals]')).toBeTruthy()
    })
  })

  it('用户查看 TradFi 永续合约图表时，看到「交易所合成合约、非股票本身」的明示位', () => {
    // Given: 选中一行带交易所元数据的股票永续（TradFi，非加密资产类别）
    // When: 渲染报价页（默认图表页签）
    const view = render(<QuoteStage {...quoteStageProps('crypto', { symbol: 'TSLAUSDT-SWAP', assetClass: 'equity' })} />)
    const notice = view.container.querySelector('[data-dshtrading-tradfi-notice]')
    // Then: 明示位出现，且合成合约与 24/7 报价两条文案位都在
    expect(notice).toBeTruthy()
    expect(notice?.textContent).toContain('tradfi.notice.title')
    expect(notice?.textContent).toContain('tradfi.notice.detail')
  })

  it('用户查看加密永续合约图表时，不出现 TradFi 明示位（加密永续不是合成股票合约）', () => {
    // Given: 选中一行加密永续（同形态、不同资产类别）
    // When: 渲染报价页（默认图表页签）
    const view = render(<QuoteStage {...quoteStageProps('crypto', { symbol: 'BTCUSDT-SWAP', assetClass: 'crypto' })} />)
    // Then: 明示位不出现
    expect(view.container.querySelector('[data-dshtrading-tradfi-notice]')).toBeNull()
  })

  it('用户在美股看图时，仅港A生效的指标不在底部词条带显示为已启用', () => {
    // Given: KDJ 只对港股/A股生效（美股关闭），当前聚焦美股（内置指标与 KDAS 类
    //        自定义指标走同一条判定，故用内置指标覆盖同一代码路径）
    for (const definition of presetDefinitions()) indicators.register(definition)
    const instances = [{
      id: 'kdj',
      params: {},
      applyScope: {
        us: { enabled: false, intervals: ['1d'] },
        cn: { enabled: true, intervals: ['1d'] },
        hk: { enabled: true, intervals: ['1d'] },
      },
    }]
    const view = render(<QuoteStage {...quoteStageProps('us', undefined, instances, [])} />)

    // When: 渲染图表页签（底部为快捷指标词条带）
    // Then: 词条存在但未标记为已启用（它在这张美股图上确实不生效）
    const bar = view.container.querySelector('[role="toolbar"][aria-label="Quick indicators"]')
    const tag = Array.from(bar?.querySelectorAll('button') ?? [])
      .find(button => button.textContent?.trim() === 'KDJ')
    expect(tag).toBeTruthy()
    expect(tag?.getAttribute('data-active')).toBeNull()

    // 对照：该指标在启用市场（A股）的图上必须标记为已启用，证明差异来自适用范围
    const cnView = render(<QuoteStage {...quoteStageProps('crypto', undefined, instances, [])} />)
    const cnBar = cnView.container.querySelector('[role="toolbar"][aria-label="Quick indicators"]')
    const cnTag = Array.from(cnBar?.querySelectorAll('button') ?? [])
      .find(button => button.textContent?.trim() === 'KDJ')
    // 加密货币市场在该实例里没有条目（缺席 = 全部应用），故此处同样标记为已启用
    expect(cnTag?.getAttribute('data-active')).toBe('true')
  })

  it('用户关闭某市场后仍能看到保留的级别数（关闭不等于清空选择）', () => {
    // Given: EMA 在美股勾了 1/7、在港股关闭但保留 15m 一条选择
    for (const definition of presetDefinitions()) indicators.register(definition)
    const instances = [{
      id: 'ema',
      params: { n1: 5, n2: 10, n3: 20, n4: 30, n5: 60, n6: 120 },
      applyScope: {
        us: { enabled: true, intervals: ['1d'] },
        hk: { enabled: false, intervals: ['15m'] },
      },
    }]
    const view = render(<QuoteStage {...quoteStageProps('us', undefined, instances, [])} />)

    // When: 打开适用范围面板
    fireEvent.click(view.getByText('indicator.picker'))
    const panel = view.container.querySelector('[aria-label="indicator.picker"]')
    const emaRow = Array.from(panel?.querySelectorAll('label') ?? [])
      .find(label => label.textContent?.trim() === 'EMA')?.parentElement
    const scopeButton = Array.from(emaRow?.querySelectorAll('button') ?? [])
      .find(button => button.textContent?.trim() === 'indicator.scope')
    fireEvent.click(scopeButton as HTMLElement)

    // Then: 港股行显示保留的 1/7，而不是误报「未选择级别」
    const hk = view.container.querySelector('[data-dshtrading-scope-market="hk"]')
    expect(hk?.textContent).toContain('indicator.scope.count')
    // 未选择级别的市场（未出现在 applyScope 的其它市场）不出现「未选择级别」
    const us = view.container.querySelector('[data-dshtrading-scope-market="us"]')
    expect(us?.textContent).not.toContain('indicator.scope.none')
  })

  it('用户在当前标的隐藏了某指标时，仍能打开其「适用范围」（跨标的全局设置，不是死按钮）', () => {
    // Given: MACD 已挂载但在当前美股标的 AAPL 上被隐藏（hiddenScopes 命中 us:AAPL）
    for (const definition of presetDefinitions()) indicators.register(definition)
    const instances = [{ id: 'macd', params: { fast: 12, slow: 26, signal: 9 }, hiddenScopes: ['us:AAPL'] }]
    const view = render(<QuoteStage {...quoteStageProps('us', undefined, instances, [])} />)

    // When: 打开指标选择器 → 点 MACD 的「适用范围」
    fireEvent.click(view.getByText('indicator.picker'))
    const panel = view.container.querySelector('[aria-label="indicator.picker"]')
    const row = panel === null
      ? null
      : Array.from(panel.querySelectorAll('label'))
        .find(label => label.textContent?.trim() === 'MACD')?.parentElement ?? null
    const scopeButton = row === null
      ? undefined
      : Array.from(row.querySelectorAll('button')).find(button => button.textContent?.trim() === 'indicator.scope')
    expect(scopeButton).toBeTruthy()
    fireEvent.click(scopeButton as HTMLElement)

    // Then: 适用范围面板照常展开（隐藏 ≠ 取消激活，设置必须仍然可改）
    expect(view.container.querySelector('[data-dshtrading-scope]')).toBeTruthy()
    expect(view.container.querySelectorAll('[data-dshtrading-scope-market]').length).toBe(6)
  })

  it('用户在指标设置里展开「适用范围」，按市场勾选级别并写入该市场配置', async () => {
    // Given: 指标插件就位（选择器有 definition）且挂载了 MACD 副图（无适用范围 = 全部应用）
    for (const definition of presetDefinitions()) indicators.register(definition)
    const writes: Array<{ id: string; market: string; scope: unknown }> = []
    const view = render(<QuoteStage {...quoteStageProps('us', undefined, [{ id: 'macd', params: { fast: 12, slow: 26, signal: 9 } }], writes)} />)

    // When: 打开指标选择器 → 点「适用范围」→ 展开美股 → 取消勾选 1d
    fireEvent.click(view.getByText('indicator.picker'))
    fireEvent.click(view.getByText('indicator.scope'))
    // Then: 适用范围面板按市场分行渲染（系统支持的六个市场）
    expect(view.container.querySelector('[data-dshtrading-scope]')).toBeTruthy()
    expect(view.container.querySelectorAll('[data-dshtrading-scope-market]').length).toBe(6)
    expect(view.getByText('indicator.scope.hint')).toBeTruthy()

    fireEvent.click(view.container.querySelector('[data-dshtrading-scope-expand="us"]') as HTMLElement)
    // 展开后该市场显示全部支持级别
    expect(view.container.querySelectorAll('[data-dshtrading-scope-level]').length).toBeGreaterThan(0)
    fireEvent.click(view.container.querySelector('[data-dshtrading-scope-level="1d"] input') as HTMLElement)

    // Then: 写入的是美股且级别已去掉 1d（不再是全部级别）
    const usWrite = writes.find(entry => entry.market === 'us')
    expect(usWrite?.id).toBe('macd')
    expect(usWrite?.scope).toEqual({ enabled: true, intervals: ['5m', '15m', '30m', '1h', '1w', '1M'] })
  })

})

describe('DerivativesStage 渲染冒烟', () => {
  it('全量数据：基差/倒计时/24h 变化/历史标签全部渲染', () => {
    const { container } = render(
      <DerivativesStage t={t} derivatives={SNAPSHOT} history={HISTORY} historyLoaded colorMode="red-up" />,
    )
    const text = container.textContent ?? ''
    expect(text).toContain('derivatives.funding')
    expect(text).toContain('derivatives.countdown')       // 结算倒计时行
    expect(text).toContain('derivatives.basis')           // 基差卡
    expect(text).toContain('-0.06%')                      // (82.26-82.31)/82.31
    expect(text).toContain('derivatives.oiChange24h')
    expect(text).toContain('+10.00%')                     // (110-100)/100
    expect(text).toContain('derivatives.fundingHistory')  // 费率历史 sparkline 标签
    expect(text).toContain('derivatives.oiTrend')         // OI 趋势标签
    expect(container.querySelectorAll('svg').length).toBeGreaterThanOrEqual(2)
  })

  it('历史不可用（loaded 且 null）→ 显示降级提示；未加载 → 不显示', () => {
    const loaded = render(
      <DerivativesStage t={t} derivatives={SNAPSHOT} history={null} historyLoaded colorMode="red-up" />,
    )
    expect(loaded.container.textContent).toContain('derivatives.historyUnavailable')
    loaded.unmount()
    const loading = render(
      <DerivativesStage t={t} derivatives={SNAPSHOT} history={null} historyLoaded={false} colorMode="red-up" />,
    )
    expect(loading.container.textContent).not.toContain('derivatives.historyUnavailable')
  })

  it('次新永续（历史不足 24h）→ 24h 变化行隐藏不误标（评审 L4）', () => {
    const recent: DerivativesHistory = {
      symbol: 'NEWUSDT-SWAP',
      source: 'okx',
      openInterest: [
        { time: Date.now() - 3600_000, value: 100 },
        { time: Date.now(), value: 150 },
      ],
    }
    const { container } = render(
      <DerivativesStage t={t} derivatives={SNAPSHOT} history={recent} historyLoaded colorMode="red-up" />,
    )
    expect(container.textContent).not.toContain('derivatives.oiChange24h')
  })
})

describe('DerivativesPane 渲染冒烟（入口化）', () => {
  it('格子点击 → onOpenStage；纯展示无发送按钮', () => {
    const onOpenStage = vi.fn()
    const { container, getByText, queryByText } = render(
      <DerivativesPane t={t} derivatives={SNAPSHOT} colorMode="red-up" onOpenStage={onOpenStage} />,
    )
    const oiCell = getByText('derivatives.oi').closest('button')
    expect(oiCell).toBeTruthy()
    fireEvent.click(oiCell as HTMLButtonElement)
    expect(onOpenStage).toHaveBeenCalledTimes(1)
    // 「分析资金面」按钮已随入口收敛移除（2026-09-04）；统一发送入口亦已下线
    expect(queryByText('derivatives.analyze')).toBeNull()
    // 预测费率有值时副行展示；资金费率格式化
    expect(container.textContent).toContain('0.0150%')
    expect(container.textContent).toContain('HYPEUSDT-SWAP · okx')
  })
})

describe('QuoteStage 行情轮询预算（global 按需取数）', () => {
  /** 记录 /api/tickers 调用的桥（真实 fetch 缝上的记录桩，不用通用 mock 工具）。 */
  function recordTickerCalls(): { calls: string[]; restore: () => void } {
    const calls: string[] = []
    const original = globalThis.fetch
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input)
      if (url.includes('/dshtrading/api/tickers')) calls.push(url)
      return new Response('{}', { status: 500 })
    }) as typeof fetch
    return { calls, restore: () => { globalThis.fetch = original } }
  }

  it('用户聚焦全球品种时只有按需取数，静置一分钟不产生周期性报价调用', async () => {
    // Given 全球（金十）标的的行情舞台 + 会记下每次 /api/tickers 调用的桥
    const bridge = recordTickerCalls()
    vi.useFakeTimers()
    try {
      // When 挂载后静置一分钟（有常驻预算的市场会多出十余拍）
      render(<QuoteStage {...quoteStageProps('global', { symbol: 'XAUUSD' })} />)
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
      const afterMount = bridge.calls.length
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
      // Then 挂载时的按需取数已发生，之后一拍都没有新增
      expect(afterMount).toBeGreaterThan(0)
      expect(bridge.calls.length).toBe(afterMount)
    } finally {
      vi.useRealTimers()
      bridge.restore()
    }
  })

  it('用户聚焦美股品种时维持 5s 常驻轮询（预算策略不误伤其它市场）', async () => {
    // Given 美股标的的行情舞台 + 同一记录桥
    const bridge = recordTickerCalls()
    vi.useFakeTimers()
    try {
      // When 挂载后静置一分钟
      render(<QuoteStage {...quoteStageProps('us', { symbol: 'AAPL' })} />)
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
      const afterMount = bridge.calls.length
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
      // Then 常驻轮询照旧推进（每分钟十余拍）
      expect(bridge.calls.length).toBeGreaterThan(afterMount + 5)
    } finally {
      vi.useRealTimers()
      bridge.restore()
    }
  })
})

/**
 * 五日级别的能力跨源接线（2026-10-14 owner 裁决）：胶囊的出现判定读桥上报的能力
 * 并集（不再按路由白名单），跨源时该级别的价格也向供数源取，且只在同源时才合并进
 * 最后一根 bar。桥用真实 Response 缝记录请求（契约化假件，不用通用 mock 工具），
 * 图表实际收到的序列由上面的 TvChart 桩回读。
 */
describe('QuoteStage 五日级别的能力跨源接线', () => {
  const SYMBOL = '600519.SH'
  const INTERVAL_KEY = 'dshtrading.interval.cn'
  /** ticker 价与最后一根 bar 的收盘价刻意不同，合流与否一眼可辨。 */
  const TICKER_PRICE = 99
  const LAST_BAR_CLOSE = 21
  /** 东财式（撑满 5 个交易日）与腾讯式（三日多）两份能力声明。 */
  const CN_FULL_CAPABILITY: MarketInfo[] = [{ id: 'cn', provider: 'tencent', klineCapabilities: [{ interval: '1m', maxBars: 2500 }] }]
  const CN_THIN_CAPABILITY: MarketInfo[] = [{ id: 'cn', provider: 'tencent', klineCapabilities: [{ interval: '1m', maxBars: 800 }] }]

  function cnBar(openTime: number, close: number): Kline {
    return { openTime, open: close, high: close + 1, low: close - 1, close, volume: 100, closeTime: openTime + 60_000 }
  }

  /** A股两个交易日（本地 2026-09-08 / 09-09）各 2 根 1m。 */
  const CN_KLINES: Kline[] = [
    cnBar(Date.UTC(2026, 8, 8, 2, 0), 10),
    cnBar(Date.UTC(2026, 8, 8, 2, 1), 11),
    cnBar(Date.UTC(2026, 8, 9, 2, 0), 20),
    cnBar(Date.UTC(2026, 8, 9, 2, 1), LAST_BAR_CLOSE),
  ]

  function jsonResponse(payload: unknown): Response {
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } })
  }

  /**
   * 记录桥请求的真实 fetch 缝（沿用本文件既有的记录桩手法）。holdCrossSourceTicker
   * 给定时，带 provider 的聚焦标的 ticker 响应挂起，直到测试显式放行。
   */
  function recordBridge(options: { provider?: string; holdCrossSourceTicker?: Promise<void> }): { calls: string[]; restore: () => void } {
    const calls: string[] = []
    const original = globalThis.fetch
    globalThis.fetch = (async (input: unknown): Promise<Response> => {
      const url = String(input)
      calls.push(url)
      if (url.includes('/dshtrading/api/klines')) {
        return jsonResponse({ klines: CN_KLINES, ...(options.provider === undefined ? {} : { provider: options.provider }) })
      }
      if (url.includes('/dshtrading/api/tickers')) {
        if (options.holdCrossSourceTicker !== undefined && url.includes(`symbols=${SYMBOL}`) && url.includes('provider=')) {
          await options.holdCrossSourceTicker
        }
        const price = url.includes('provider=eastmoney') ? TICKER_PRICE : LAST_BAR_CLOSE
        return jsonResponse({ tickers: { [SYMBOL]: { ok: true, ticker: { symbol: SYMBOL, price, prevClose: 10, changePercent: 1, timestamp: Date.UTC(2026, 8, 9, 2, 1, 30) } } } })
      }
      return new Response('{}', { status: 500 })
    }) as typeof fetch
    return { calls, restore: () => { globalThis.fetch = original } }
  }

  /** 只看聚焦标的的 ticker 请求（大盘指数轮询打的是别的 symbols）。 */
  function symbolTickerCalls(calls: readonly string[]): string[] {
    return calls.filter(url => url.includes('/dshtrading/api/tickers') && url.includes(`symbols=${SYMBOL}`))
  }

  /** 图表最后一帧的最后一根收盘价（合流与否的观测点）。 */
  function lastChartClose(): number | undefined {
    const frame = chart.frames[chart.frames.length - 1] ?? []
    return frame[frame.length - 1]?.close
  }

  /** 级别胶囊条的文本（t 直出词典 key）。 */
  function intervalTabs(view: { container: HTMLElement }): string {
    return view.container.querySelector('[aria-label="interval"]')?.textContent ?? ''
  }

  /** 内存版 localStorage 假件（jsdom 默认原点下该全局不可用）：棘轮禁用 vi.* 通用
   *  mock，这里手写契约假件并按用例隔离，用完还原全局。 */
  let storageDescriptor: PropertyDescriptor | undefined

  beforeEach(() => {
    chart.frames.length = 0
    storageDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    const backing = new Map<string, string>()
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      writable: true,
      value: {
        getItem: (key: string) => backing.get(key) ?? null,
        setItem: (key: string, value: string) => { backing.set(key, value) },
        removeItem: (key: string) => { backing.delete(key) },
      },
    })
  })

  afterEach(() => {
    if (storageDescriptor === undefined) delete (globalThis as { localStorage?: unknown }).localStorage
    else Object.defineProperty(globalThis, 'localStorage', storageDescriptor)
  })

  it('用户的 A 股靠并集里的东财声明撑满 5 个交易日时，五日胶囊出现且记忆不被改写', async () => {
    // Given cn 的 active 路由是腾讯、能力并集里有 1m/2500 根，且上次记住的级别是 5d
    const bridge = recordBridge({ provider: 'eastmoney' })
    publishMarketProviders(CN_FULL_CAPABILITY)
    localStorage.setItem(INTERVAL_KEY, '5d')
    vi.useFakeTimers()
    try {
      // When 挂载并等首帧取数结算
      const view = render(<QuoteStage {...quoteStageProps('cn', { symbol: SYMBOL })} />)
      await act(async () => { await vi.advanceTimersByTimeAsync(1) })

      // Then 胶囊里出现 '5d'、记忆保持 5d、且按该级别的口径真的取了数
      expect(intervalTabs(view)).toContain('interval.5d')
      expect(localStorage.getItem(INTERVAL_KEY)).toBe('5d')
      expect(bridge.calls.some(url => url.includes('/klines') && url.includes('interval=1m') && url.includes('limit=2500'))).toBe(true)
    } finally {
      vi.useRealTimers()
      bridge.restore()
    }
  })

  it('用户的能力并集还没上报时，五日胶囊不出现但记忆里的级别不被丢弃', async () => {
    // Given markets 行里没有任何能力声明（桥未上报，不是「无能力」）
    const bridge = recordBridge({ provider: 'eastmoney' })
    publishMarketProviders([{ id: 'cn', provider: 'tencent' }])
    localStorage.setItem(INTERVAL_KEY, '5d')
    vi.useFakeTimers()
    try {
      // When 挂载并等首帧结算
      const view = render(<QuoteStage {...quoteStageProps('cn', { symbol: SYMBOL })} />)
      await act(async () => { await vi.advanceTimersByTimeAsync(1) })

      // Then 胶囊不出现、记忆原样保留、五日取数不发生（日K参考照常）
      expect(intervalTabs(view)).not.toContain('interval.5d')
      expect(localStorage.getItem(INTERVAL_KEY)).toBe('5d')
      expect(bridge.calls.some(url => url.includes('/klines') && url.includes('interval=1m'))).toBe(false)
      expect(bridge.calls.some(url => url.includes('/klines') && url.includes('interval=1d'))).toBe(true)
    } finally {
      vi.useRealTimers()
      bridge.restore()
    }
  })

  it('用户的市场只声明 1m/800 根（三日多）时，五日胶囊不出现且记忆回落为日K', async () => {
    // Given 能力并集最大只有 800 根 1m
    const bridge = recordBridge({ provider: 'eastmoney' })
    publishMarketProviders(CN_THIN_CAPABILITY)
    localStorage.setItem(INTERVAL_KEY, '5d')
    vi.useFakeTimers()
    try {
      // When 挂载并等首帧结算
      const view = render(<QuoteStage {...quoteStageProps('cn', { symbol: SYMBOL })} />)
      await act(async () => { await vi.advanceTimersByTimeAsync(1) })

      // Then 胶囊不出现、记忆被回落守卫改写成 1d、没有按五日口径取过数
      expect(intervalTabs(view)).not.toContain('interval.5d')
      expect(localStorage.getItem(INTERVAL_KEY)).toBe('1d')
      expect(bridge.calls.some(url => url.includes('/klines') && url.includes('interval=1m'))).toBe(false)
      expect(bridge.calls.some(url => url.includes('/klines') && url.includes('interval=1d'))).toBe(true)
    } finally {
      vi.useRealTimers()
      bridge.restore()
    }
  })

  it('用户的五日 bar 来自非 active 的源时，该级别的价格向同一源取并与 bar 合流', async () => {
    // Given cn 的 active 是腾讯、五日取数由东财供数（响应里标明 provider=eastmoney）
    const bridge = recordBridge({ provider: 'eastmoney' })
    publishMarketProviders(CN_FULL_CAPABILITY)
    localStorage.setItem(INTERVAL_KEY, '5d')
    vi.useFakeTimers()
    try {
      // When 挂载后推过一拍 5s ticker 轮询
      render(<QuoteStage {...quoteStageProps('cn', { symbol: SYMBOL })} />)
      await act(async () => { await vi.advanceTimersByTimeAsync(1) })
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })

      // Then 该级别的 ticker 请求带 provider=eastmoney（且只有聚焦标的这条带）
      const symbolTickers = symbolTickerCalls(bridge.calls)
      expect(symbolTickers.length).toBeGreaterThan(0)
      expect(symbolTickers[symbolTickers.length - 1]).toContain('provider=eastmoney')
      expect(bridge.calls.filter(url => url.includes('/tickers') && url.includes('provider=')).every(url => url.includes(`symbols=${SYMBOL}`))).toBe(true)
      // 同源合流：图表最后一根收盘价被该源的价格推进（原始最后一根是 21）
      expect(lastChartClose()).toBe(TICKER_PRICE)
    } finally {
      vi.useRealTimers()
      bridge.restore()
    }
  })

  it('用户的五日 bar 与 active 同源时不多发 ticker 请求，也不带 provider', async () => {
    // Given 五日 bar 的供数源就是 active 路由（腾讯）
    const bridge = recordBridge({ provider: 'tencent' })
    publishMarketProviders(CN_FULL_CAPABILITY)
    localStorage.setItem(INTERVAL_KEY, '5d')
    vi.useFakeTimers()
    try {
      // When 挂载结算后推过一拍 5s ticker 轮询
      render(<QuoteStage {...quoteStageProps('cn', { symbol: SYMBOL })} />)
      await act(async () => { await vi.advanceTimersByTimeAsync(1) })
      const before = symbolTickerCalls(bridge.calls).length
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
      const after = symbolTickerCalls(bridge.calls)

      // Then 一拍仍只有一条请求（不为跨源判定多打一次），且不带 provider
      expect(after.length - before).toBe(1)
      expect(after.every(url => !url.includes('provider='))).toBe(true)
    } finally {
      vi.useRealTimers()
      bridge.restore()
    }
  })

  it('用户切回日K后才收到跨源 ticker 的报价时，不把它合并进当前 bar', async () => {
    // Given 五日 bar 由东财供数，且东财的 ticker 响应挂在途中（尚未落地）
    let release = (): void => {}
    const held = new Promise<void>((resolve) => { release = resolve })
    const bridge = recordBridge({ provider: 'eastmoney', holdCrossSourceTicker: held })
    publishMarketProviders(CN_FULL_CAPABILITY)
    localStorage.setItem(INTERVAL_KEY, '5d')
    vi.useFakeTimers()
    try {
      const view = render(<QuoteStage {...quoteStageProps('cn', { symbol: SYMBOL })} />)
      await act(async () => { await vi.advanceTimersByTimeAsync(1) })
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })

      // When 用户切回日K（当前 bar 序列改由 active 的腾讯供数）后才收到东财的价
      const dayTab = Array.from(view.container.querySelectorAll('[aria-label="interval"] button'))
        .find(button => button.textContent === 'interval.1d')
      fireEvent.click(dayTab as HTMLElement)
      await act(async () => { await vi.advanceTimersByTimeAsync(1) })
      const closeBefore = lastChartClose()
      await act(async () => { release(); await vi.advanceTimersByTimeAsync(1) })

      // Then 东财的价没有混进腾讯的 bar（头部报价照常走 ticker，不影响序列）
      expect(closeBefore).toBe(LAST_BAR_CLOSE)
      expect(lastChartClose()).toBe(closeBefore)
      expect(lastChartClose()).not.toBe(TICKER_PRICE)
    } finally {
      vi.useRealTimers()
      bridge.restore()
    }
  })

  it('用户从五日切回日K后 ticker 请求不再带 provider（只有五日级别跨源时带）', async () => {
    // Given cn 的 active 是腾讯、五日取数由东财供数
    const bridge = recordBridge({ provider: 'eastmoney' })
    publishMarketProviders(CN_FULL_CAPABILITY)
    localStorage.setItem(INTERVAL_KEY, '5d')
    vi.useFakeTimers()
    try {
      // When 五日级别推过一拍 ticker 轮询
      const view = render(<QuoteStage {...quoteStageProps('cn', { symbol: SYMBOL })} />)
      await act(async () => { await vi.advanceTimersByTimeAsync(1) })
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
      const fiveDayTick = symbolTickerCalls(bridge.calls).at(-1) ?? ''

      // Then 这一拍带 provider=eastmoney（与 bar 同源）
      expect(fiveDayTick).toContain('provider=eastmoney')

      // When 用户切回日K再推一盘
      const dayTab = Array.from(view.container.querySelectorAll('[aria-label="interval"] button'))
        .find(button => button.textContent === 'interval.1d')
      fireEvent.click(dayTab as HTMLElement)
      await act(async () => { await vi.advanceTimersByTimeAsync(1) })
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })

      // Then 日K级别的 ticker 走 active 路由，不带 provider
      const dayTick = symbolTickerCalls(bridge.calls).at(-1) ?? ''
      expect(dayTick).not.toContain('provider=')
      expect(dayTick).not.toBe(fiveDayTick)
    } finally {
      vi.useRealTimers()
      bridge.restore()
    }
  })
})

