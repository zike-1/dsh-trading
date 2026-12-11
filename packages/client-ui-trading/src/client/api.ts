/**
 * Bridge client: same-origin fetch wrappers over /dshtrading/api (the node
 * half registers the route behind the browser-auth fence; same-origin fetch
 * carries the auth cookie by default).
 */
import type { AmvHistory } from '@dshtrading/indicators'
import type { AccountBalance, DerivativesData, DerivativesHistory, Kline, MarketId, MarketInfo, Order, Orderbook, Position, TickerOutcome, TradeFill, TradeTick } from './types.ts'
import type { DividendReplayResult, FormulaReplayResult, FundamentalsPackage, GoldObservation, InstrumentAssetClass, InstrumentForm, SouthboundHoldingHistory } from '@dshtrading/api'
import type { CustomIndicatorRecord, IndicatorApplyScope, IndicatorInstance } from '@dshtrading/indicators'
import type { KnowledgeCard } from '@dshtrading/knowledge'
import type { CustomStrategyRecord, CustomScreenerRecord } from '@dshtrading/strategies'
import type { FloatShareEvent } from './float-history.ts'
import type { FxSnapshot, HoldingsBaseCurrency, HoldingsBookSnapshot, NewHolding, NewHoldingInput } from './holdings-types.ts'
import type { GuiOrderApprovalContext } from './gui-approval.ts'
import type { StrategyRightPanelPayload } from './screener-results-store.ts'

export class BridgeError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message)
  }
}

async function getJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, { headers: { accept: 'application/json' }, ...(signal === undefined ? {} : { signal }) })
  if (response.status === 401) throw new BridgeError(401, 'unauthorized')
  if (response.status === 403) throw new BridgeError(403, 'forbidden')
  if (!response.ok) {
    // 非 2xx 也读 body（2026-09-04）：桥的协议错误带 code（如 TRADING_NO_TRADE_SERVICE），
    // 调用方据此区分「服务未挂」与「凭证缺失」；body 非 JSON 时静默回退状态码信息。
    const body = await response.json().catch(() => undefined) as { code?: string; message?: string } | undefined
    const detail = typeof body?.message === 'string' && body.message !== '' ? `: ${body.message}` : ''
    throw new BridgeError(response.status, `bridge ${path} failed: ${response.status}${detail}`, body?.code)
  }
  const wire = await response.json() as T
  // 桥的业务错误信封是 HTTP 200 + { ok:false, code, message }；必须转成 rejection，
  // 否则调用方拿到 undefined 当成功值（会以 .map-of-undefined 之类的次生错误炸开）。
  if (wire !== null && typeof wire === 'object' && (wire as { ok?: unknown }).ok === false) {
    const business = wire as { code?: string; message?: string }
    throw new BridgeError(200, `${business.code ?? 'TRADING_UNKNOWN'}: ${business.message ?? 'bridge business error'}`, business.code)
  }
  return wire
}

/** Installed markets + active provider slugs (drives the sidebar tab strip). */
export async function fetchMarkets(): Promise<MarketInfo[]> {
  const wire = await getJson<{ markets: MarketInfo[] }>('/dshtrading/api/markets')
  return wire.markets ?? []
}

/** Batched tickers; per-symbol outcomes are independent (bad codes don't sink the batch). */
export async function fetchTickers(market: MarketId, symbols: string[], provider?: string, signal?: AbortSignal): Promise<Record<string, TickerOutcome>> {
  const query = new URLSearchParams({ market, symbols: symbols.join(',') })
  // 只在显式指定源时带上：未注册的源由桥以 400 拒绝，不静默换源。
  if (provider !== undefined && provider !== '') query.set('provider', provider)
  const wire = await getJson<{ tickers: Record<string, TickerOutcome> }>(`/dshtrading/api/tickers?${query.toString()}`, signal)
  return wire.tickers ?? {}
}

export async function fetchKlines(market: MarketId, symbol: string, interval: string, limit: number): Promise<Kline[]> {
  const query = new URLSearchParams({ market, symbol, interval, limit: String(limit) })
  const wire = await getJson<{ klines: Kline[] }>(`/dshtrading/api/klines?${query.toString()}`)
  return Array.isArray(wire.klines) ? wire.klines : []
}

/**
 * 与 fetchKlines 同一条路径，另外回报**本次实际供数的 provider slug**（桥未标注时
 * 缺席）。只给需要知道「这根 bar 是谁给的」的路径用（五日级别的跨源合流判定）；
 * fetchKlines 的签名与返回值保持不动，策略/契约依赖它只拿 bar 序列。
 */
export async function fetchKlinesFrom(market: MarketId, symbol: string, interval: string, limit: number): Promise<{ klines: Kline[]; provider?: string }> {
  const query = new URLSearchParams({ market, symbol, interval, limit: String(limit) })
  const wire = await getJson<{ klines: Kline[]; provider?: string }>(`/dshtrading/api/klines?${query.toString()}`)
  const klines = Array.isArray(wire.klines) ? wire.klines : []
  return typeof wire.provider === 'string' && wire.provider !== '' ? { klines, provider: wire.provider } : { klines }
}

/**
 * 衍生品指标快照（issue #38，crypto 专属）。连接器未实现 getDerivatives（现货/股票
 * 数据源）或取数失败 → null：面板整体隐藏，不报错横幅。
 */
export async function fetchDerivatives(market: MarketId, symbol: string): Promise<DerivativesData | null> {
  try {
    const query = new URLSearchParams({ market, symbol })
    const wire = await getJson<{ ok: boolean; derivatives: DerivativesData }>(`/dshtrading/api/derivatives?${query.toString()}`)
    return wire.derivatives ?? null
  } catch {
    return null
  }
}

/**
 * 衍生品历史序列（issue #54，「衍生品」页签趋势卡）。连接器未实现
 * getDerivativesHistory 或取数失败 → null：趋势卡隐藏、快照读数保留。
 */
export async function fetchDerivativesHistory(market: MarketId, symbol: string): Promise<DerivativesHistory | null> {
  try {
    const query = new URLSearchParams({ market, symbol })
    const wire = await getJson<{ ok: boolean; history: DerivativesHistory }>(`/dshtrading/api/derivatives/history?${query.toString()}`)
    return wire.history ?? null
  } catch {
    return null
  }
}

/**
 * 盘口快照（issue #39）。连接器未实现 getOrderbook（yahoo/stooq/腾讯 r_hk）或
 * 取数失败 → null：竖栏降级为「未提供盘口」提示，不报错横幅。
 */
export async function fetchOrderbook(market: MarketId, symbol: string): Promise<Orderbook | null> {
  try {
    const query = new URLSearchParams({ market, symbol })
    const wire = await getJson<{ ok: boolean; orderbook: Orderbook }>(`/dshtrading/api/orderbook?${query.toString()}`)
    return wire.orderbook ?? null
  } catch {
    return null
  }
}

/**
 * 最近逐笔成交（issue #39，时间升序）。连接器未实现 getRecentTrades 或失败 → null：
 * 流水段隐藏；成功但空数组 → []（展示空态由调用方判断 length）。
 */
export async function fetchRecentTrades(market: MarketId, symbol: string, limit = 50): Promise<TradeTick[] | null> {
  try {
    const query = new URLSearchParams({ market, symbol, limit: String(limit) })
    const wire = await getJson<{ ok: boolean; trades: TradeTick[] }>(`/dshtrading/api/trades?${query.toString()}`)
    return Array.isArray(wire.trades) ? wire.trades : []
  } catch {
    return null
  }
}

/* ------------------------------------------------------------------ */
/* 交易台（issue #40）：只读查询 + 强制 dry-run 下单                        */
/* ------------------------------------------------------------------ */

/**
 * 交易只读面的不可用原因（2026-09-04）：此前 400（服务未挂）与 TRADING_CREDENTIALS_MISSING
 * 都被吞成 null，分区一律显示「凭证未配置」——把服务缺失误导成配置问题。
 */
export type TradeRowsReason = 'ok' | 'no-trade-service' | 'credentials-missing' | 'unavailable'

export interface TradeRowsResult<Row> {
  /** 行数据；null = 不可用（原因见 reason）。 */
  rows: Row[] | null
  reason: TradeRowsReason
}

/** BridgeError → 分区语义原因映射（老部署无 code 时按 400 状态回退判服务未挂）。 */
export function tradeRowsReasonOf(error: unknown): TradeRowsReason {
  if (error instanceof BridgeError) {
    if (error.code === 'TRADING_NO_TRADE_SERVICE' || (error.status === 400 && !error.code)) return 'no-trade-service'
    if (error.code === 'TRADING_CREDENTIALS_MISSING') return 'credentials-missing'
  }
  return 'unavailable'
}

/** 持仓快照。交易服务未挂（400）→ no-trade-service；凭证缺失 → credentials-missing。 */
export async function fetchTradePositions(market: MarketId): Promise<TradeRowsResult<Position>> {
  try {
    const wire = await getJson<{ ok: boolean; positions: Position[] }>(`/dshtrading/api/trade/positions?market=${market}`)
    return { rows: Array.isArray(wire.positions) ? wire.positions : [], reason: 'ok' }
  } catch (error) {
    return { rows: null, reason: tradeRowsReasonOf(error) }
  }
}

/** 余额快照（可选面）。未实现/失败 → unavailable；服务未挂/凭证缺失同持仓语义。 */
export async function fetchTradeBalances(market: MarketId): Promise<TradeRowsResult<AccountBalance>> {
  try {
    const wire = await getJson<{ ok: boolean; balances: AccountBalance[] }>(`/dshtrading/api/trade/balances?market=${market}`)
    return { rows: Array.isArray(wire.balances) ? wire.balances : [], reason: 'ok' }
  } catch (error) {
    return { rows: null, reason: tradeRowsReasonOf(error) }
  }
}

/** 当前挂单（可选面）。未实现/失败 → unavailable（rows null）。 */
export async function fetchTradeOpenOrders(market: MarketId): Promise<TradeRowsResult<Order>> {
  try {
    const wire = await getJson<{ ok: boolean; orders: Order[] }>(`/dshtrading/api/trade/orders?market=${market}`)
    return Array.isArray(wire.orders) ? { rows: wire.orders, reason: 'ok' } : { rows: null, reason: 'unavailable' }
  } catch (error) {
    return { rows: null, reason: tradeRowsReasonOf(error) }
  }
}

/** 最近成交流水（可选面）。未实现/失败 → unavailable（rows null）。 */
export async function fetchTradeFills(market: MarketId): Promise<TradeRowsResult<TradeFill>> {
  try {
    const wire = await getJson<{ ok: boolean; fills: TradeFill[] }>(`/dshtrading/api/trade/fills?market=${market}`)
    return Array.isArray(wire.fills) ? { rows: wire.fills, reason: 'ok' } : { rows: null, reason: 'unavailable' }
  } catch (error) {
    return { rows: null, reason: tradeRowsReasonOf(error) }
  }
}

export interface GuiOrderInput {
  symbol: string
  side: 'buy' | 'sell'
  type: 'market' | 'limit'
  quantity: number
  price?: number | undefined
}

export interface GuiOrderResult {
  order?: Order
  /** 实盘请求收到模拟回执或已经结束的券商委托，结果在面板按状态显示。 */
  receiptIssue?: 'simulated' | 'rejected' | 'expired' | 'canceled'
  error?: string
  /** 宿主或网关回执无法排除已受理，待券商对账。 */
  uncertain?: boolean
  /**
   * 宿主回带的稳定业务错误码（如 TRADING_APPROVAL_DENIED）。UI 与意图追踪据此
   * 区分「动作已定论（审批拒绝/参数被拒）」与「结果未知（网关/网络失败）」。
   */
  code?: string
}

/**
 * GUI 实盘下单（只做真交易）：直接打到连接器报单，但**先过宿主逐动作审批**。
 * 请求体带提交身份（`sessionId` 审批绑定 + `intentId` 稳定意图）；宿主没批就没有
 * 订单，回执里的稳定错误码（如 TRADING_APPROVAL_DENIED）原样带回 UI。
 * @param market - 市场。
 * @param input - 订单参数。
 * @param context - 提交身份（官方当前会话 + 稳定意图）。
 * @returns 订单或失败原因（含错误码）。
 */
export async function placeGuiOrder(market: MarketId, input: GuiOrderInput, context: GuiOrderApprovalContext): Promise<GuiOrderResult> {
  try {
    const response = await fetch(`/dshtrading/api/trade/order?market=${market}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ...input,
        dryRun: false,
        // 无会话时显式送空串：让宿主给出权威拒绝（客户端不自行放行/拒绝）。
        sessionId: context.sessionId ?? '',
        intentId: context.intentId,
      }),
    })
    const wire = await response.json().catch(() => ({})) as { ok?: boolean; order?: Order; code?: string; message?: string }
    if (!response.ok || wire.ok !== true || typeof wire.order?.id !== 'string' || wire.order.id.trim() === '') {
      const msg = wire.message || wire.code || `HTTP ${response.status}`
      console.warn('[dsh-trading] gui order response:', wire.code, wire.message)
      return { error: msg, ...(wire.code === undefined ? {} : { code: wire.code }) }
    }
    const order = wire.order
    if (order.dryRun === true) return { receiptIssue: 'simulated' }
    if (order.dryRun !== false) return { uncertain: true }
    switch (order.status) {
      case 'new':
      case 'filled':
      case 'partially_filled':
        return { order }
      case 'rejected':
      case 'expired':
      case 'canceled':
        return { receiptIssue: order.status }
      default:
        return { uncertain: true }
    }
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'Network request failed' }
  }
}

/** 兼容别名（历史命名；同样走实盘 + 审批路径，必须带提交身份）。 */
export async function placeGuiDryRunOrder(market: MarketId, input: GuiOrderInput, context: GuiOrderApprovalContext): Promise<Order | null> {
  const res = await placeGuiOrder(market, input, context)
  return res.order ?? null
}

/**
 * GUI 撤单（issue #40）：DELETE /trade/order?market&id&symbol——与下单同门槛，
 * 同样带会话与稳定意图走宿主逐动作审批。
 * @param market - 市场。
 * @param orderId - 订单 id。
 * @param symbol - 可选（按 (symbol, id) 双键定位订单的交易所必填）。
 * @param context - 提交身份（官方当前会话 + 稳定意图）。
 * @returns 是否撤单成功（拒绝归因由宿主决定，前端只显示失败）。
 */
export async function cancelGuiOrder(
  market: MarketId,
  orderId: string,
  symbol: string | undefined,
  context: GuiOrderApprovalContext,
): Promise<boolean> {
  try {
    const query = new URLSearchParams({
      market,
      id: orderId,
      ...(symbol ? { symbol } : {}),
      sessionId: context.sessionId ?? '',
      intentId: context.intentId,
    })
    const response = await fetch(`/dshtrading/api/trade/order?${query.toString()}`, {
      method: 'DELETE',
      headers: { accept: 'application/json' },
    })
    const wire = await response.json().catch(() => ({})) as { ok?: boolean; canceled?: boolean; code?: string; message?: string }
    if (!response.ok || wire.ok !== true || wire.canceled !== true) {
      console.warn('[dsh-trading] gui cancel rejected:', wire.code, wire.message)
      return false
    }
    return true
  } catch {
    return false
  }
}

/**
 * 动态全集标的名册（Issue #15）：可传 q 进行上游在线检索。未支持或失败时回退空数组。
 * 形态/资产类别随 wire 透传（2026-10-08 加密永续；P4 已在 `SymbolInfoWire` 落地），
 * 客户端据此渲染形态徽标与 TradFi 归属——**不按符号猜资产类别**。
 */
export type SymbolInfo = { symbol: string; name?: string; form?: InstrumentForm; assetClass?: InstrumentAssetClass }

export async function fetchSymbols(market: MarketId, q?: string, signal?: AbortSignal): Promise<SymbolInfo[]> {
  const query = new URLSearchParams({ market, ...(q ? { query: q } : {}) })
  const wire = await getJson<{ symbols: SymbolInfo[] }>(`/dshtrading/api/symbols?${query.toString()}`, signal)
  return Array.isArray(wire.symbols) ? wire.symbols : []
}

/**
 * 拉取自定义指标列表（Issue #19）。失败必须 reject：空数组只表示「确实没有
 * 自定义指标」，桥不可达是另一回事。把失败吞成空数组会让「桥挂了」和「没有
 * 自定义指标」变成同一个状态——2026-10-14 KDAS「自建指标不见了」正是这条路径
 * （一次性 fetch 静默空数组 + 只在 SSE 失效信号时重拉 = 瞬时失败即永久缺失且
 * 界面不可见）。失败分类与重试见 indicator-load.ts。
 */
export async function fetchCustomIndicators(): Promise<CustomIndicatorRecord[]> {
  const wire = await getJson<{ ok: boolean; indicators: CustomIndicatorRecord[] }>('/dshtrading/api/indicators/custom')
  return Array.isArray(wire.indicators) ? wire.indicators : []
}

/** 删除自定义指标。 */
export async function deleteCustomIndicator(id: string): Promise<boolean> {
  try {
    const query = new URLSearchParams({ id })
    const response = await fetch(`/dshtrading/api/indicators/custom?${query.toString()}`, {
      method: 'DELETE',
      headers: { accept: 'application/json' },
    })
    if (!response.ok) return false
    const wire = await response.json() as { ok?: boolean; removed?: boolean }
    return wire.ok === true && wire.removed === true
  } catch {
    return false
  }
}

/** 拉取知识库卡片全集列表（Issue #24）。 */
export async function fetchKnowledgeCards(): Promise<KnowledgeCard[]> {
  try {
    const wire = await getJson<{ ok: boolean; cards: KnowledgeCard[] }>('/dshtrading/api/knowledge/cards')
    return Array.isArray(wire.cards) ? wire.cards : []
  } catch (err) {
    console.warn('[dsh-trading] fetchKnowledgeCards failed, fallback to empty:', err)
    return []
  }
}

/* ------------------------------------------------------------------ */
/* 新闻情报流（issue #37）                                                */
/* ------------------------------------------------------------------ */

export interface ClientNewsItem {
  source: string
  title: string
  url: string
  publishedAt: string
}

export interface ClientNewsResult {
  items: ClientNewsItem[]
  unavailable: string[]
}

/**
 * 标的新闻（issue #37）。Kit 未注册或会话不活跃 → null：面板显示空态提示。
 * 只返回与标的相关的条目；无相关内容即空列表，无市场要闻兜底。
 */
export async function fetchNews(market: MarketId, symbol?: string, limit = 20, signal?: AbortSignal): Promise<ClientNewsResult | null> {
  try {
    const query = new URLSearchParams({ market, ...(symbol ? { symbol } : {}), limit: String(limit) })
    const wire = await getJson<{ ok: boolean; items: ClientNewsItem[]; unavailable: string[] }>(
      `/dshtrading/api/news?${query.toString()}`, signal,
    )
    return { items: wire.items ?? [], unavailable: wire.unavailable ?? [] }
  } catch {
    return null
  }
}

/**
 * 市场快讯（金十接入，2026-09-13；桥 /flash）：光标翻页 + 可选关键词搜索。
 * 失败（未装数据源/凭证缺失/上游故障）返回 null，由视图显示可操作提示——
 * 不回落成空列表冒充「没有快讯」。
 */
export async function fetchFlash(options: { cursor?: string; keyword?: string; limit?: number; hot?: readonly string[] } = {}, signal?: AbortSignal): Promise<ClientFlashPage | null> {
  try {
    const query = new URLSearchParams({ limit: String(options.limit ?? 30) })
    if (options.cursor !== undefined && options.cursor !== '') query.set('cursor', options.cursor)
    if (options.keyword !== undefined && options.keyword !== '') query.set('keyword', options.keyword)
    if (options.hot !== undefined && options.hot.length > 0) query.set('hot', options.hot.join(','))
    const wire = await getJson<{ ok: boolean; items: ClientNewsItem[]; nextCursor?: string; hasMore?: boolean }>(
      '/dshtrading/api/flash?' + query.toString(), signal,
    )
    return {
      items: wire.items ?? [],
      hasMore: wire.hasMore === true,
      ...(wire.nextCursor !== undefined ? { nextCursor: wire.nextCursor } : {}),
    }
  } catch {
    return null
  }
}

export interface ClientFlashPage {
  items: ClientNewsItem[]
  nextCursor?: string
  hasMore: boolean
}

/* ------------------------------------------------------------------ */
/* 宏观/利率（金十接入，2026-09-15）                                        */
/* ------------------------------------------------------------------ */

/** 当周经济数据条目（数值为上游快照原样字符串；actual 缺省 = 未公布）。 */
export interface ClientMacroCalendarEntry {
  publishedAt: string
  star: number
  /** 地区（标题前缀推断；空串 = 未识别，仅「全部」视图可见）。 */
  region: string
  title: string
  previous?: string
  consensus?: string
  actual?: string
  revised?: string
  affect?: string
}

/** 央行最新利率条目。 */
export interface ClientMacroRateEntry {
  region: string
  bankName: string
  rate: string
  publishedAt: string
  indicatorName?: string
}

/**
 * 当周经济日历（桥 /macro/calendar；官方 MCP list_calendar）。失败（未装金十连接器/
 * 上游故障）返回 null，由视图显示可操作提示——不回落成空列表冒充「没有数据」。
 */
export async function fetchMacroCalendar(limit: number, signal?: AbortSignal): Promise<ClientMacroCalendarEntry[] | null> {
  try {
    const wire = await getJson<{ ok: boolean; items: ClientMacroCalendarEntry[] }>(`/dshtrading/api/macro/calendar?limit=${limit}`, signal)
    return Array.isArray(wire.items) ? wire.items : []
  } catch {
    return null
  }
}

/** 央行最新利率（桥 /macro/rates；网页版接口全量，地区过滤在面板）。失败 → null。 */
export async function fetchMacroRates(signal?: AbortSignal): Promise<ClientMacroRateEntry[] | null> {
  try {
    const wire = await getJson<{ ok: boolean; items: ClientMacroRateEntry[] }>('/dshtrading/api/macro/rates', signal)
    return Array.isArray(wire.items) ? wire.items : []
  } catch {
    return null
  }
}

/* ------------------------------------------------------------------ */
/* 通达信选股公式（2026-11-04）：桥经 zettaranc 技能调通达信自己的公式引擎     */
/* ------------------------------------------------------------------ */

export interface ClientTdxFormula {
  /** 通达信里的公式名（调用用这个）。 */
  code: string
  name: string
}

/** 通达信没开时 available:false + 原因（不是「没有公式」）。 */
export type ClientTdxFormulas =
  | { available: true; formulas: ClientTdxFormula[] }
  | { available: false; reason: string }

export interface ClientTdxPick {
  /** 600795.SH 形式。 */
  code: string
  name: string
}

export type ClientTdxSelect =
  | { available: true; formula: string; tradeDate: string; scanned: number; totalHits: number; picks: ClientTdxPick[] }
  | { available: false; reason: string }

/** 技能单只视图（zettaranc StockView 的子集；砖块、B1、卖出信号、黄白线、BOLL 等）。 */
export interface ClientZtStockView {
  as_of?: string
  /** 技能分析失败的原因（缺 K 线、除权文件读不了等）；有它时其余字段都是默认值，不能当结论看。 */
  error?: string
  industry?: string
  brick?: string
  /** RED / GREEN（砖块方块的颜色）。 */
  brick_trend?: string
  red_bricks?: number
  sells_today?: string[]
  sell_dates?: Record<string, string[]>
  brick_action?: string
  b1_today?: string
  b1_text?: string
  b1_streak?: number
  add_verdict?: string
  flyaway?: string
  sells?: string[]
  boll_day?: string
  boll_week?: string
  macd_veto?: boolean
  close?: number
  pct_chg?: number
  line?: string
  white?: number
  yellow?: number
  weekly_b1_today?: string
  weekly_b1_text?: string
  weekly_b1_streak?: number
  weekly_white?: number
  weekly_yellow?: number
  b1_flaws?: string[]
  b1_flaw_penalty?: number
  effective_b1_score?: number
  industry_code?: string
  industry_name?: string
  sector_breadth_pct?: number | null
  sector_mf_5d_yi?: number | null
  sector_tier?: string
  is_sector_leader?: boolean
  dual_stop?: {
    key_bar_kind?: string
    structure_stop?: number
    structure_stop_pct?: number
    hard_stop_half?: number
    hard_stop_clear?: number
    primary_stop?: number
    primary_stop_pct?: number
    breached?: string[]
  }
  kelly_sizing?: {
    suggested_cap_pct?: number
    half_kelly_pct?: number
    table_fee_cap_pct?: number
    amv_gate_level?: string
    summary?: string
  }
  ma240?: number
  ma240_dist_pct?: number | null
  ma240_pressure?: string
  b2_disabled_reason?: string
}

export interface ClientZtReviewItem {
  /** 6 位代码。 */
  code: string
  name: string
  /** 按每日报告的选股规则：true = 留下。 */
  kept: boolean
  /** 剔除原因（留下时为空）。 */
  reason: string
  /** 买入理由（剔除时为空）。 */
  reasons: string[]
  view: ClientZtStockView
  /** A / HK；港股只作参考。 */
  market?: string
  /** 港股的参考说明（规则按 A 股、未复权等）。 */
  notes?: string[]
  /** kept 留下 / dropped 剔除 / stale 待复核（本地数据早于选股日）。缺省按 kept 推断。 */
  status?: 'kept' | 'dropped' | 'stale'
}

export interface ClientZtAmv {
  date?: string
  /** BULL / BEAR。 */
  state?: string
  since?: string
  days_in_state?: number
  gate_level?: string
  macd_phase?: string
  macd_phase_code?: string
  macd_hint?: string
}

export interface ZtChartSnapshot {
  symbol: string
  bars: { date: string; open: number; high: number; low: number; close: number; volume: number }[]
}

export interface ZtHkDiagnosisInput {
  diagnosis: true
  chartDate?: string
  chartSnapshot?: ZtChartSnapshot
}

export interface ZtDailyBar {
  date: string
  state: 'forming' | 'closed'
}

/** 技能不在 / 报错时 available:false + 原因。 */
export type ClientZtReview =
  | { available: true; items: ClientZtReviewItem[]; amv: ClientZtAmv | null; dailyBar?: ZtDailyBar }
  | { available: false; reason: string }

/** 按每日报告的规则复核几只股票（桥 POST /zt/review）：选股页签的过滤、Z哥诊断卡。请求失败 → null。 */
export async function runZtReview(codes: readonly string[], source?: string, date?: string, diagnosis?: ZtHkDiagnosisInput, signal?: AbortSignal): Promise<ClientZtReview | null> {
  try {
    const response = await fetch('/dshtrading/api/zt/review', {
      method: 'POST',
      ...(signal ? { signal } : {}),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        codes,
        ...diagnosis,
        ...(source !== undefined && source !== '' ? { source } : {}),
        ...(date !== undefined && /^\d{8}$/.test(date) ? { date } : {}),
      }),
    })
    if (!response.ok) return null
    const wire = await response.json() as { ok?: boolean; available?: boolean; reason?: string; items?: ClientZtReviewItem[]; amv?: ClientZtAmv | null; dailyBar?: ZtDailyBar }
    if (wire.ok !== true) return null
    if (wire.available !== true) return { available: false, reason: wire.reason ?? '' }
    if (diagnosis && (!wire.dailyBar || !['forming', 'closed'].includes(wire.dailyBar.state) ||
        wire.dailyBar.date.replaceAll('-', '') !== wire.items?.[0]?.view?.as_of?.replaceAll('-', ''))) return null
    return { available: true, items: Array.isArray(wire.items) ? wire.items : [], amv: wire.amv ?? null, ...(wire.dailyBar ? { dailyBar: wire.dailyBar } : {}) }
  } catch {
    return null
  }
}

/* ------------------------------------------------------------------ */
/* 每日报告与前向检验（2026-11-04）：「报告」页签                          */
/* ------------------------------------------------------------------ */

export type ClientReportDays = { available: true; days: string[]; lastPublished?: string } | { available: false; reason: string }

export type ReportGenerationStatus =
  | { state: 'idle' | 'running' }
  | { state: 'failed'; reason?: string }
  | { state: 'generated'; date: string; published: boolean; reason: string }
  | { state: 'skipped'; reason: string }

export async function reportGeneration(start: boolean, signal: AbortSignal): Promise<ReportGenerationStatus> {
  const response = await fetch('/dshtrading/api/reports/regenerate', {
    method: start ? 'POST' : 'GET', signal, cache: 'no-store',
    ...(start ? { headers: { 'content-type': 'application/json' }, body: '{}' } : {}),
  })
  if (!response.ok) throw new Error('Report service unavailable')
  return await response.json() as ReportGenerationStatus
}

/** 每日报告（zettaranc 技能 data/YYYY-MM-DD.json，字段见 daily_selection_report.collect_report）。 */
export interface ClientReport {
  date?: string
  data_date?: string
  generated_at?: string
  backfilled?: boolean
  dsh_sync?: { ok?: boolean; error?: string; gated?: boolean; gate_reason?: string }
  behind_days?: number | null
  amv?: {
    date?: string; state?: string; since?: string; days_in_state?: number; pct_chg?: number; bull_at?: number | null; bear_at?: number | null
    ma10?: number | null; above_ma10?: boolean; dist_ma10_pct?: number | null
    white?: number | null; yellow?: number | null; line_position?: string
    upper_shadow_warning?: boolean; intraday_max_pct?: number; intraday_fakeout_warning?: boolean
    macd_dif?: number | null; macd_dea?: number | null; macd_hist?: number | null
    macd_phase?: string; macd_phase_code?: string; macd_hint?: string
    gate_level?: string; gate_hint?: string; warnings?: string[]
    series?: Array<{ date: string; close: number; open?: number; high?: number; low?: number; state?: string; ma10?: number; white?: number; yellow?: number }>
  } | null
  amv_behind?: boolean
  csi300_thermometer?: {
    trade_date?: string
    status?: string
    level?: string
    today_amount_yi?: number
    avg20_amount_yi?: number
    vol_ratio?: number
    vol_ratio_3d?: number
    hint?: string
    etfs?: Array<{ code: string; name?: string; amount_yi: number; vol_ratio: number }>
  } | null
  etf_penetration?: {
    trade_date?: string
    penetration_pct?: number
    delta_pct?: number | null
    delta_5d_pct?: number | null
    etf_total_aum_yi?: number
    aum_delta_yi?: number | null
    top4_aum_yi?: number
    index_close?: number
    index_free_float_yi?: number
    etf_count?: number
    benchmark_924_pct?: number
    ratio_to_924_pct?: number
    level?: string
    status?: string
    hint?: string
    series?: Array<{ date: string; penetration_pct: number; etf_total_aum_yi?: number; index_close?: number }>
  } | null
  sector_breadth?: {
    as_of?: string
    total_sectors?: number
    sectors?: Array<{
      industry_code?: string
      industry_name: string
      member_count?: number
      bull_count?: number
      white_above_yellow_ratio: number
      mf_5d_net_yi?: number | null
      pick_count?: number
      tier?: string
      leaders?: Array<{ code: string; name: string }>
    }>
    pick_clusters?: Array<{
      industry_code?: string
      industry_name: string
      white_above_yellow_ratio?: number | null
      mf_5d_net_yi?: number | null
      tier?: string
      codes: string[]
      names?: string[]
    }>
  } | null
  holdings?: Array<ClientZtStockView & { code: string; name?: string; sells_today?: string[] }>
  blocks?: Array<{ name: string; formula?: string; known?: boolean; count?: number }>
  picks?: Array<ClientZtStockView & { code: string; name?: string; sources?: string[]; reasons?: string[] }>
  dropped?: Array<{ code: string; name?: string; sources?: string[]; reason?: string }>
  dividend?: { total?: number; failed?: number; white_above_yellow?: boolean; timeframe?: string; b1?: Array<ClientZtStockView & { code: string; name?: string }> } | null
  follow_up?: { summary?: Record<string, { count?: number; avg?: number; win_rate?: number; avg_excess?: number }> }
  rules?: { exclude?: string; add?: string; amv?: string }
}

export type ClientReportDay =
  | { available: true; date: string; report: ClientReport; goldObservation?: GoldObservation; goldObservationNotice?: 'invalid' }
  | { available: false; reason: string }

export interface ClientForwardGroup {
  days: number
  count: number
  avg: number | null
  win_rate: number | null
  beat_random_rate: number | null
  excess_vs_random: number | null
  excess_ci: [number, number] | null
}

/** 前向检验（技能 modules/forward_test.py 的输出）。 */
export interface ClientForwardTest {
  horizons?: number[]
  local_through?: string
  report_days?: number
  pending_days?: number
  summary?: Record<string, { picks: ClientForwardGroup; dropped: ClientForwardGroup; verdict?: string; bench_avg?: number | null; random_avg?: number | null }>
  by_source?: Record<string, Record<string, ClientForwardGroup>>
  days?: Array<{ date: string; picks: number; dropped: number; universe: Record<string, number | null>; bench: Record<string, number | null>; picks_avg: Record<string, number | null>; dropped_avg: Record<string, number | null> }>
  notes?: string[]
}

export type ClientForwardTestResult = { available: true; result: ClientForwardTest } | { available: false; reason: string }

/** 已有报告的日期（桥 GET /reports，最新在前）。请求失败 → null。 */
export async function fetchReportDays(signal?: AbortSignal): Promise<ClientReportDays | null> {
  try {
    const wire = await getJson<{ available?: boolean; days?: string[]; reason?: string; lastPublished?: string }>('/dshtrading/api/reports', signal)
    if (wire.available !== true) return { available: false, reason: wire.reason ?? '' }
    return { available: true, days: Array.isArray(wire.days) ? wire.days : [], ...(wire.lastPublished ? { lastPublished: wire.lastPublished } : {}) }
  } catch {
    return null
  }
}

export async function fetchDividendReplay(signal: AbortSignal): Promise<DividendReplayResult | null> {
  try {
    return await getJson<DividendReplayResult>('/dshtrading/api/reports/replay', signal)
  } catch {
    return null
  }
}

export async function fetchFormulaReplay(signal: AbortSignal): Promise<FormulaReplayResult | null> {
  try {
    return await getJson<FormulaReplayResult>('/dshtrading/api/reports/replay?dataset=formulas', signal)
  } catch {
    return null
  }
}

/** 一天的报告（桥 GET /reports/day）。请求失败 → null。 */
export async function fetchReportDay(date: string, signal?: AbortSignal): Promise<ClientReportDay | null> {
  try {
    const wire = await getJson<{ available?: boolean; date?: string; report?: ClientReport; goldObservation?: GoldObservation; goldObservationNotice?: 'invalid'; reason?: string }>(
      `/dshtrading/api/reports/day?${new URLSearchParams({ date }).toString()}`, signal)
    if (wire.available !== true || wire.report === undefined) return { available: false, reason: wire.reason ?? '' }
    return {
      available: true,
      date: wire.date ?? date,
      report: wire.report,
      ...(wire.goldObservation ? { goldObservation: wire.goldObservation } : {}),
      ...(wire.goldObservationNotice ? { goldObservationNotice: wire.goldObservationNotice } : {}),
    }
  } catch {
    return null
  }
}

/** 前向检验（桥 GET /zt/forward-test，技能命令行算；refresh=true 绕过服务端缓存重算）。请求失败 → null。 */
export async function fetchForwardTest(signal?: AbortSignal, refresh = false): Promise<ClientForwardTestResult | null> {
  try {
    const url = refresh ? '/dshtrading/api/zt/forward-test?refresh=1' : '/dshtrading/api/zt/forward-test'
    const wire = await getJson<{ available?: boolean; result?: ClientForwardTest; reason?: string }>(url, signal)
    if (wire.available !== true || wire.result === undefined) return { available: false, reason: wire.reason ?? '' }
    return { available: true, result: wire.result }
  } catch {
    return null
  }
}

/** 图表下方的数据新鲜度（桥 GET /data-status）：日期都是 YYYY-MM-DD，没有 = null。 */
export interface ClientDataStatus {
  localThrough: string | null
  amvThrough: string | null
}

/** 本地日线、活跃市值各到哪天。请求失败 → null（不显示这一行）。 */
export async function fetchDataStatus(symbol: string, signal?: AbortSignal): Promise<ClientDataStatus | null> {
  try {
    const wire = await getJson<{ localThrough?: unknown; amvThrough?: unknown }>(`/dshtrading/api/data-status?${new URLSearchParams({ symbol }).toString()}`, signal)
    const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null)
    return { localThrough: text(wire.localThrough), amvThrough: text(wire.amvThrough) }
  } catch {
    return null
  }
}

/** 通达信自定义选股公式列表（桥 /tdx/formulas）。请求失败 → null。 */
export async function fetchTdxFormulas(signal?: AbortSignal): Promise<ClientTdxFormulas | null> {
  try {
    const wire = await getJson<{ ok: boolean; available: boolean; formulas?: ClientTdxFormula[]; reason?: string }>('/dshtrading/api/tdx/formulas', signal)
    if (wire.available !== true) return { available: false, reason: wire.reason ?? '' }
    return { available: true, formulas: Array.isArray(wire.formulas) ? wire.formulas : [] }
  } catch {
    return null
  }
}

/** 用通达信引擎跑一个选股公式（桥 POST /tdx/select；boards 空 = 全部 A 股）。请求失败 → null。 */
export async function runTdxSelect(formula: string, boards: readonly string[]): Promise<ClientTdxSelect | null> {
  try {
    const response = await fetch('/dshtrading/api/tdx/select', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ formula, boards }),
    })
    if (!response.ok) return null
    const wire = await response.json() as {
      ok?: boolean; available?: boolean; reason?: string; formula?: string; tradeDate?: string
      scanned?: number; totalHits?: number; picks?: ClientTdxPick[]
    }
    if (wire.ok !== true) return null
    if (wire.available !== true) return { available: false, reason: wire.reason ?? '' }
    return {
      available: true,
      formula: wire.formula ?? formula,
      tradeDate: wire.tradeDate ?? '',
      scanned: wire.scanned ?? 0,
      totalHits: wire.totalHits ?? 0,
      picks: Array.isArray(wire.picks) ? wire.picks : [],
    }
  } catch {
    return null
  }
}

/* ------------------------------------------------------------------ */
/* 预测市场（Polymarket 接入，2026-10-11）                                  */
/* ------------------------------------------------------------------ */

/** 档位条目（概率口径与归一化键由连接器实现，客户端只读不改写）。 */
export interface ClientPredictionBucket {
  /** 稳定档位键（如 `no_change`；服务端归一化，客户端不重算）。 */
  key: string
  /** 上游标签原文（展示用）。 */
  label: string
  /** 利率变动（bps；降息为负）。未识别形态 = undefined。 */
  changeBps?: number
  /** 隐含概率（0..1）。 */
  probability: number
  bestBid?: number
  bestAsk?: number
  spread?: number
  /** 盘口深度（美元）。 */
  liquidity?: number
  volume?: number
  volume24h?: number
  /** 仍可下单（上游 market 级 acceptingOrders）。 */
  acceptingOrders: boolean
  closed: boolean
  /** 与上次观察的差值；**首次观察缺省**（不是 0）。 */
  changeSincePrevious?: number
}

/** 一场 FOMC 决议会议。 */
export interface ClientPredictionMeeting {
  id: string
  slug: string
  title: string
  endDate: string
  meetingWindow?: string
  closed: boolean
  buckets: ClientPredictionBucket[]
  /** 各档概率之和（健康检查用，实测正常区间约 [0.98, 1.03]）。 */
  probabilitySum: number
  /** 数据质量提示（空数组 = 全部健康）。 */
  degraded: string[]
}

/**
 * 预测市场取数结果。
 *
 * **刻意不用 `null` 表示失败**（与 macro 两个 fetcher 的差异，理由在验收要求）：
 * 「连接器没装」（TRADING_NOT_IMPLEMENTED）、「上游失败」与「真的没有会议」是三种
 * 不同的事实，面板要分别提示。返回 `null` 会把前两者压成同一个值，正是
 * 「把失败画成没有数据」的形态。
 */
export type ClientPredictionResult =
  | { status: 'ok'; fetchedAt: string; meetings: ClientPredictionMeeting[] }
  | { status: 'error'; code: string; message: string }

/**
 * FOMC 决议档位与隐含概率（桥 /prediction/fomc）。失败 → 明确错误状态
 * （`status: 'error'` 带 code），由 UI 决定提示；绝不回落成空数组。
 */
export async function fetchPredictionFomc(signal?: AbortSignal): Promise<ClientPredictionResult> {
  try {
    const wire = await getJson<{ ok: boolean; fetchedAt: string; meetings: ClientPredictionMeeting[] }>('/dshtrading/api/prediction/fomc', signal)
    if (!Array.isArray(wire.meetings)) {
      return { status: 'error', code: 'TRADING_PROTOCOL', message: 'bridge returned no meetings array' }
    }
    return { status: 'ok', fetchedAt: wire.fetchedAt, meetings: wire.meetings }
  } catch (error) {
    if (error instanceof BridgeError) {
      return { status: 'error', code: error.code ?? 'TRADING_PROTOCOL', message: error.message }
    }
    return { status: 'error', code: 'TRADING_NETWORK', message: error instanceof Error ? error.message : String(error) }
  }
}

/* ------------------------------------------------------------------ */
/* SSE 失效信号订阅（issue #30 / P1）                                        */
/* ------------------------------------------------------------------ */

/** 拉取自定义策略名册（issue #31，桥 /strategies/custom；前端校验后并入名册）。 */
export async function fetchCustomStrategies(): Promise<CustomStrategyRecord[]> {
  try {
    const wire = await getJson<{ ok: boolean; strategies: CustomStrategyRecord[] }>('/dshtrading/api/strategies/custom')
    return Array.isArray(wire.strategies) ? wire.strategies : []
  } catch (err) {
    console.warn('[dsh-trading] fetchCustomStrategies failed, fallback to empty:', err)
    return []
  }
}

/** 删除策略（策略管理）：自定义移除 / 内置落墓碑，均返回是否生效。 */
export async function deleteCustomStrategy(id: string): Promise<boolean> {
  try {
    const query = new URLSearchParams({ id })
    const response = await fetch(`/dshtrading/api/strategies/custom?${query.toString()}`, {
      method: 'DELETE',
      headers: { accept: 'application/json' },
    })
    if (!response.ok) return false
    const wire = await response.json() as { ok?: boolean; removed?: boolean }
    return wire.ok === true && wire.removed === true
  } catch {
    return false
  }
}

/** 保存（新增/覆盖）自定义策略（策略管理）：桥侧 vm 沙箱校验通过才落盘。 */
export async function saveCustomStrategy(input: {
  id: string
  title: string
  horizon: string
  summary: string
  paramsJson: string
  computeSource: string
  overridesBuiltin?: boolean
}): Promise<{ ok: true; overridesBuiltin: boolean } | { ok: false; reason: string } | null> {
  try {
    const response = await fetch('/dshtrading/api/strategies/custom', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    })
    if (!response.ok) return null
    const wire = await response.json() as { ok?: boolean; message?: string; overridesBuiltin?: boolean }
    if (wire.ok === true) return { ok: true, overridesBuiltin: wire.overridesBuiltin === true }
    return { ok: false, reason: wire.message ?? 'validation failed' }
  } catch (err) {
    console.warn('[dsh-trading] saveCustomStrategy failed:', err)
    return null
  }
}

/** 恢复内置策略出厂默认（策略管理）：清覆盖记录与墓碑。 */
export async function resetStrategy(id: string): Promise<{ ok: boolean; changed: boolean } | null> {
  try {
    const response = await fetch('/dshtrading/api/strategies/reset', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id }),
    })
    if (!response.ok) return null
    const wire = await response.json() as { ok?: boolean; changed?: boolean }
    return { ok: wire.ok === true, changed: wire.changed === true }
  } catch (err) {
    console.warn('[dsh-trading] resetStrategy failed:', err)
    return null
  }
}

/** 内置删除墓碑清单（策略管理）：GUI 据此展示灰卡与恢复入口。 */
export async function fetchStrategyTombstones(): Promise<string[]> {
  try {
    const wire = await getJson<{ ok: boolean; deleted: string[] }>('/dshtrading/api/strategies/tombstones')
    return Array.isArray(wire.deleted) ? wire.deleted : []
  } catch (err) {
    console.warn('[dsh-trading] fetchStrategyTombstones failed, fallback to empty:', err)
    return []
  }
}

/* ------------------------------------------------------------------ */
/* 自定义选股器（选股器管理，2026-09-07）                                     */
/* ------------------------------------------------------------------ */

export interface ScreenerBatchScanInput {
  screenerId: string
  market?: string | undefined
  scope?: 'main' | 'all' | 'pool' | undefined
  scanLimit?: number | undefined
  params?: Record<string, number> | undefined
  symbols?: Array<{ market?: string; symbol: string; name?: string }> | undefined
}

export interface ScreenerBatchScanResponse {
  ok: true
  screenerId: string
  dataDate: string
  universeSize: number
  scanned: number
  failed: number
  elapsedMs: number
  cached: boolean
  hits: Array<{
    market: string
    symbol: string
    name?: string
    date: string
    price: number
    metrics: Record<string, number>
    reason: string
    reasonKey?: string
    reasonParams?: Record<string, string | number>
  }>
}

/** 后端全市场高速批量选股：本地通达信+daily-bars 零网络直扫；不可用时返回 null 由前端回退逐只扫描。 */
export async function scanScreener(input: ScreenerBatchScanInput): Promise<ScreenerBatchScanResponse | null> {
  try {
    const response = await fetch('/dshtrading/api/strategies/screeners/scan', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    })
    if (!response.ok) return null
    const wire = (await response.json()) as ScreenerBatchScanResponse | { ok: false }
    if (!wire || wire.ok !== true || !Array.isArray(wire.hits)) return null
    return wire
  } catch (err) {
    console.warn('[dsh-trading] scanScreener failed, fallback to per-symbol scan:', err)
    return null
  }
}

/** 拉取自定义选股器名册（含内置覆盖记录；前端校验后并入名册）。 */
export async function fetchCustomScreeners(): Promise<CustomScreenerRecord[]> {
  try {
    const wire = await getJson<{ ok: boolean; screeners: CustomScreenerRecord[] }>('/dshtrading/api/strategies/screeners')
    return Array.isArray(wire.screeners) ? wire.screeners : []
  } catch (err) {
    console.warn('[dsh-trading] fetchCustomScreeners failed, fallback to empty:', err)
    return []
  }
}

/** 保存（新增/覆盖）自定义选股器：桥侧 vm 沙箱校验通过才落盘。 */
export async function saveCustomScreener(input: {
  id: string
  title: string
  summary: string
  paramsJson: string
  columnsJson: string
  evaluateSource: string
  overridesScreener?: boolean
}): Promise<{ ok: true; overridesScreener: boolean } | { ok: false; reason: string } | null> {
  try {
    const response = await fetch('/dshtrading/api/strategies/screeners', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    })
    if (!response.ok) return null
    const wire = await response.json() as { ok?: boolean; message?: string; overridesScreener?: boolean }
    if (wire.ok === true) return { ok: true, overridesScreener: wire.overridesScreener === true }
    return { ok: false, reason: wire.message ?? 'validation failed' }
  } catch (err) {
    console.warn('[dsh-trading] saveCustomScreener failed:', err)
    return null
  }
}

/** 删除选股器（选股器管理）：自定义移除 / 内置落墓碑，均返回是否生效。 */
export async function deleteCustomScreener(id: string): Promise<boolean> {
  try {
    const query = new URLSearchParams({ id })
    const response = await fetch(`/dshtrading/api/strategies/screeners?${query.toString()}`, {
      method: 'DELETE',
      headers: { accept: 'application/json' },
    })
    if (!response.ok) return false
    const wire = await response.json() as { ok?: boolean; removed?: boolean }
    return wire.ok === true && wire.removed === true
  } catch {
    return false
  }
}

/** 恢复内置选股器出厂默认（选股器管理）：清覆盖记录与墓碑。 */
export async function resetScreener(id: string): Promise<{ ok: boolean; changed: boolean } | null> {
  try {
    const response = await fetch('/dshtrading/api/strategies/screeners/reset', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id }),
    })
    if (!response.ok) return null
    const wire = await response.json() as { ok?: boolean; changed?: boolean }
    return { ok: wire.ok === true, changed: wire.changed === true }
  } catch (err) {
    console.warn('[dsh-trading] resetScreener failed:', err)
    return null
  }
}

/* ------------------------------------------------------------------ */
/* 自选股 + 选中标的（issue #32 / P3）：host store 为 SSOT                  */
/* ------------------------------------------------------------------ */

/** host 侧自选行（WatchlistsMap：market → 行数组；不含客户端种子回退；groups = 分组 id 多归属）。 */
export type HostWatchlistRow = {
  market: string
  symbol: string
  name?: string
  form?: InstrumentForm
  assetClass?: InstrumentAssetClass
  groups?: string[]
}
export type HostWatchlists = Record<string, HostWatchlistRow[]>

/** host 侧自定义分组（issue #82 wire 形状）。 */
export interface HostWatchlistGroup {
  id: string
  name: string
  createdAt: number
}

/** 读取 host 自选全量（启动同步与 SSE 重拉）。 */
export async function fetchHostWatchlists(): Promise<HostWatchlists> {
  try {
    const wire = await getJson<{ ok: boolean; watchlists: HostWatchlists }>('/dshtrading/api/watchlists')
    return wire.watchlists ?? {}
  } catch (err) {
    console.warn('[dsh-trading] fetchHostWatchlists failed, fallback to local mirror:', err)
    throw err instanceof BridgeError ? err : new BridgeError(0, 'watchlists unavailable')
  }
}

/** 追加一行（POST /watchlists；groups 供分组视图下添加直落归属）。 */
export async function addHostWatchlistRow(instrument: { market: string; symbol: string; name?: string; form?: InstrumentForm; assetClass?: InstrumentAssetClass; groups?: string[] }): Promise<boolean> {
  try {
    const response = await fetch('/dshtrading/api/watchlists', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(instrument),
    })
    if (!response.ok) return false
    const wire = await response.json() as { ok?: boolean }
    return wire.ok === true
  } catch {
    return false
  }
}

/** 移除一行（DELETE /watchlists?market&symbol）。 */
export async function removeHostWatchlistRow(market: string, symbol: string): Promise<boolean> {
  try {
    const query = new URLSearchParams({ market, symbol })
    const response = await fetch(`/dshtrading/api/watchlists?${query.toString()}`, {
      method: 'DELETE',
      headers: { accept: 'application/json' },
    })
    if (!response.ok) return false
    const wire = await response.json() as { ok?: boolean }
    return wire.ok === true
  } catch {
    return false
  }
}

/** 一次性迁移导入（POST /watchlists/import；host 非空时服务端拒绝，幂等）。 */
export async function importHostWatchlists(rows: HostWatchlists): Promise<boolean> {
  try {
    const response = await fetch('/dshtrading/api/watchlists/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ watchlists: rows }),
    })
    if (!response.ok) return false
    const wire = await response.json() as { ok?: boolean }
    return wire.ok === true
  } catch {
    return false
  }
}

/** 读取 host 选中标的（GET /selection）。 */
export async function fetchHostSelection(): Promise<HostWatchlistRow | null> {
  try {
    const wire = await getJson<{ ok: boolean; instrument: HostWatchlistRow | null }>('/dshtrading/api/selection')
    return wire.instrument ?? null
  } catch {
    return null
  }
}

/** 设置 host 选中标的（PUT /selection；watchlist_select 工具与左栏点击同源）。 */
export async function putHostSelection(instrument: { market: string; symbol: string; name?: string; form?: InstrumentForm; assetClass?: InstrumentAssetClass } | null): Promise<boolean> {
  try {
    const response = await fetch('/dshtrading/api/selection', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ instrument }),
    })
    if (!response.ok) return false
    const wire = await response.json() as { ok?: boolean }
    return wire.ok === true
  } catch {
    return false
  }
}

/* ------------------------------------------------------------------ */
/* 自定义分组（issue #82）：注册表 CRUD + 行级 membership                   */
/* ------------------------------------------------------------------ */

/** 读取分组注册表（GET /watchlist-groups；桥缺席/失败 → null，调用方维持现状）。 */
export async function fetchHostWatchlistGroups(): Promise<HostWatchlistGroup[] | null> {
  try {
    const wire = await getJson<{ ok: boolean; groups: HostWatchlistGroup[] }>('/dshtrading/api/watchlist-groups')
    return Array.isArray(wire.groups) ? wire.groups : []
  } catch {
    return null
  }
}

/** 创建分组（POST /watchlist-groups）；同名业务拒绝 → 'duplicate'。 */
export async function createHostWatchlistGroup(name: string): Promise<{ ok: true; group: HostWatchlistGroup } | { ok: false; reason: 'duplicate' | 'unavailable' }> {
  try {
    const response = await fetch('/dshtrading/api/watchlist-groups', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name }),
    })
    if (!response.ok) return { ok: false, reason: 'unavailable' }
    const wire = await response.json() as { ok?: boolean; group?: HostWatchlistGroup; code?: string; reason?: string }
    if (wire.ok === true && wire.group !== undefined) return { ok: true, group: wire.group }
    // code 是机器可读判据（审查 L4）；缺 code 的旧桥按 reason 文案兜底。
    if (wire.code === 'duplicate' || (wire.reason ?? '').includes('already exists')) return { ok: false, reason: 'duplicate' }
    return { ok: false, reason: 'unavailable' }
  } catch {
    return { ok: false, reason: 'unavailable' }
  }
}

/** 重命名分组（PUT /watchlist-groups）。 */
export async function renameHostWatchlistGroup(id: string, name: string): Promise<{ ok: true; group: HostWatchlistGroup } | { ok: false; reason: 'duplicate' | 'not-found' | 'unavailable' }> {
  try {
    const response = await fetch('/dshtrading/api/watchlist-groups', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id, name }),
    })
    if (!response.ok) return { ok: false, reason: 'unavailable' }
    const wire = await response.json() as { ok?: boolean; group?: HostWatchlistGroup; code?: string; reason?: string }
    if (wire.ok === true && wire.group !== undefined) return { ok: true, group: wire.group }
    // 审查 L4：not-found（组已被别处删除）与同名冲突此前同形，一律显示「名称已存在」。
    if (wire.code === 'not-found' || (wire.reason ?? '').includes('no such group id')) return { ok: false, reason: 'not-found' }
    if (wire.code === 'duplicate' || (wire.reason ?? '').includes('already exists')) return { ok: false, reason: 'duplicate' }
    return { ok: false, reason: 'unavailable' }
  } catch {
    return { ok: false, reason: 'unavailable' }
  }
}

/** 删除分组（DELETE /watchlist-groups?id=；host 同步剥离所有行上的归属）。 */
export async function deleteHostWatchlistGroup(id: string): Promise<boolean> {
  try {
    const query = new URLSearchParams({ id })
    const response = await fetch(`/dshtrading/api/watchlist-groups?${query.toString()}`, {
      method: 'DELETE',
      headers: { accept: 'application/json' },
    })
    if (!response.ok) return false
    const wire = await response.json() as { ok?: boolean }
    return wire.ok === true
  } catch {
    return false
  }
}

/** 加入分组（POST /watchlist-group-members；行缺席 host 自动物化）。 */
export async function addHostWatchlistGroupMember(id: string, market: string, symbol: string, name?: string): Promise<boolean> {
  try {
    const response = await fetch('/dshtrading/api/watchlist-group-members', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id, market, symbol, ...(name !== undefined ? { name } : {}) }),
    })
    if (!response.ok) return false
    const wire = await response.json() as { ok?: boolean }
    return wire.ok === true
  } catch {
    return false
  }
}

/** 移出分组（DELETE /watchlist-group-members?id&market&symbol）。 */
export async function removeHostWatchlistGroupMember(id: string, market: string, symbol: string): Promise<boolean> {
  try {
    const query = new URLSearchParams({ id, market, symbol })
    const response = await fetch(`/dshtrading/api/watchlist-group-members?${query.toString()}`, {
      method: 'DELETE',
      headers: { accept: 'application/json' },
    })
    if (!response.ok) return false
    const wire = await response.json() as { ok?: boolean }
    return wire.ok === true
  } catch {
    return false
  }
}

/* ------------------------------------------------------------------ */
/* 图表激活名册 host SSOT（issue #63）                                      */
/* ------------------------------------------------------------------ */

/** 全量读取 host 激活名册（GET /chart/indicators）。 */
export async function fetchChartActivations(): Promise<IndicatorInstance[]> {
  try {
    const wire = await getJson<{ ok: boolean; instances: IndicatorInstance[] }>('/dshtrading/api/chart/indicators')
    return Array.isArray(wire.instances) ? wire.instances : []
  } catch {
    return []
  }
}

/**
 * 挂载/更新一个激活实例（PUT /chart/indicators；未知 id → ok:false，转 false）。
 * issue #72：带 scope（market+symbol）时写该标的的参数覆盖，不动全局 params。
 * 可见性写：scope 带 visible，params 缺省。不带 market 是全局开关，只带 market 是整市场。
 * applyScope：传该实例的完整适用范围表（整表替换；空表清空该字段，落回全部应用）。
 */
export async function putChartActivation(
  id: string,
  params?: Record<string, number>,
  scope?: { market?: string; symbol?: string; visible?: boolean },
  applyScope?: IndicatorApplyScope,
): Promise<boolean> {
  try {
    const response = await fetch('/dshtrading/api/chart/indicators', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id,
        ...(params !== undefined ? { params } : {}),
        ...(applyScope !== undefined ? { applyScope } : {}),
        ...(scope !== undefined ? {
          ...(scope.market !== undefined ? { market: scope.market } : {}),
          ...(scope.symbol !== undefined ? { symbol: scope.symbol } : {}),
          ...(scope.visible !== undefined ? { visible: scope.visible } : {}),
        } : {}),
      }),
    })
    if (!response.ok) return false
    const wire = await response.json() as { ok?: boolean }
    return wire.ok === true
  } catch {
    return false
  }
}

/** 摘除一个激活实例（DELETE /chart/indicators?id=）。 */
export async function removeChartActivation(id: string): Promise<boolean> {
  try {
    const query = new URLSearchParams({ id })
    const response = await fetch(`/dshtrading/api/chart/indicators?${query.toString()}`, {
      method: 'DELETE',
      headers: { accept: 'application/json' },
    })
    if (!response.ok) return false
    const wire = await response.json() as { ok?: boolean }
    return wire.ok === true
  } catch {
    return false
  }
}

/** 一次性迁移导入本地激活名册（POST /chart/indicators/import；host 非空拒绝 → false）。 */
export async function importChartActivations(instances: IndicatorInstance[]): Promise<boolean> {
  try {
    const response = await fetch('/dshtrading/api/chart/indicators/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ instances }),
    })
    if (!response.ok) return false
    const wire = await response.json() as { ok?: boolean; imported?: boolean }
    return wire.ok === true && wire.imported === true
  } catch {
    return false
  }
}

/**
 * store 词汇（v1）：镜像 host 半 @dshtrading/eventbus 的 TradingEventStore.
 * 浏览器半不 import node 包（避免把 cordis 拖进 client bundle）——词汇是封闭
 * 小集合，镜像漂移的代价是 handler 不触发（降级为现状），可接受。
 */
export type TradingEventStoreName =
  | 'indicators'
  | 'strategies'
  | 'knowledge'
  | 'watchlists'
  | 'selection'
  | 'routing'
  | 'chart'
  | 'tasks'
  | 'holdings'

type TradingEventHandlers = Partial<Record<TradingEventStoreName, () => void>>

/** 模块级单例：多视图共享一条 EventSource 连接（多标签页各自一条，天然隔离）。 */
let tradingEventSource: EventSource | null = null
const tradingEventListeners = new Set<(store: TradingEventStoreName) => void>()
/** 桥就绪监听者（EventSource `open`）：首连与每次自动重连都触发一次。 */
const tradingBridgeReadyListeners = new Set<() => void>()

function ensureTradingEventSource(): void {
  if (tradingEventSource !== null) return
  // 无 EventSource（老浏览器/非 web 环境）→ 一次性 fetch 的现状兜底。
  if (typeof window === 'undefined' || typeof EventSource === 'undefined') return
  const source = new EventSource('/dshtrading/api/events')
  // `open` 是「桥可达」的唯一客户端证据（onerror 只说明连接断了，原生重连成功
  // 与否没有别的回调）：挂载期拉取若发生在桥就绪之前，这里是唯一能自愈的触发点。
  source.addEventListener('open', () => {
    for (const listener of [...tradingBridgeReadyListeners]) listener()
  })
  source.addEventListener('store.changed', (event) => {
    try {
      const data = JSON.parse((event as MessageEvent).data as string) as { store?: string }
      if (typeof data.store !== 'string') return
      for (const listener of [...tradingEventListeners]) listener(data.store as TradingEventStoreName)
    } catch {
      /* 坏帧忽略（总线只发 JSON 信号，正常不会发生） */
    }
  })
  source.onerror = () => {
    /* EventSource 原生自动重连；桥未挂载（503）时持续失败 = 降级现状，不打扰用户 */
  }
  tradingEventSource = source
}

/**
 * 订阅失效信号：store 名 → refetch 回调。返回退订函数；最后一个订阅者退订时
 * 关闭连接（视图互斥挂载下 quote/strategy/knowledge 轮流订阅不堆积）。
 */
export function subscribeTradingEvents(handlers: TradingEventHandlers): () => void {
  ensureTradingEventSource()
  const listener = (store: TradingEventStoreName): void => { handlers[store]?.() }
  tradingEventListeners.add(listener)
  return () => {
    tradingEventListeners.delete(listener)
    if (tradingEventListeners.size === 0 && tradingEventSource !== null) {
      tradingEventSource.close()
      tradingEventSource = null
    }
  }
}

/**
 * 订阅「桥就绪」通知（EventSource `open`：首连与每次自动重连）。加载期失败的
 * 自定义指标靠它在桥可用的第一时间重拉（2026-10-14），不必等下一次失效信号。
 */
export function subscribeTradingBridgeReady(handler: () => void): () => void {
  ensureTradingEventSource()
  tradingBridgeReadyListeners.add(handler)
  return () => { tradingBridgeReadyListeners.delete(handler) }
}

/**
 * 更新提示点（自动更新插件 @dshtrading/client-ui-updater 的桥状态）：
 * GET /dshtrading/api/updater/state，仅取 available 布尔。桥缺席（老部署/
 * headless 404）→ null（点永不亮，不报错横幅）。
 */
export interface UpdateBadgeState {
  available: boolean
  version?: string
}

export async function fetchUpdateBadge(): Promise<UpdateBadgeState | null> {
  try {
    const wire = await getJson<{
      environment?: { supported?: boolean }
      check?: { available?: boolean, latest?: { version?: string } }
    }>('/dshtrading/api/updater/state')
    if (wire.environment?.supported !== true) return { available: false }
    return {
      available: wire.check?.available === true,
      ...(wire.check?.latest?.version === undefined ? {} : { version: wire.check.latest.version }),
    }
  } catch {
    return null
  }
}

/** 拉取标的综合基本面与多期财务矩阵数据（Issue #36，富途牛牛风格工作台数据源）。 */
export async function fetchFundamentals(market: MarketId, symbol: string, signal?: AbortSignal): Promise<FundamentalsPackage | undefined> {
  try {
    const query = new URLSearchParams({ market, symbol })
    const wire = await getJson<{ ok: boolean; fundamentals?: FundamentalsPackage }>(`/dshtrading/api/fundamentals?${query.toString()}`, signal)
    return wire.fundamentals
  } catch (err) {
    console.warn(`[dsh-trading] fetchFundamentals ${market}/${symbol} failed:`, err)
    return undefined
  }
}

/**
 * 港股通持股历史（GUI「港股通持股比例」副图，2026-10-13；契约 §5 冻结签名）。
 * 信封字段名是 southboundHoldings。宿主未装该端点、标的不在港股通范围或上游
 * 失败 → undefined：副图整体隐藏（空 ≠ 0，不画零线），主图与其它指标不受影响。
 */
export async function fetchSouthboundHoldings(market: MarketId, symbol: string, signal?: AbortSignal): Promise<SouthboundHoldingHistory | undefined> {
  try {
    const query = new URLSearchParams({ market, symbol })
    const wire = await getJson<{ ok: boolean; southboundHoldings?: SouthboundHoldingHistory }>(`/dshtrading/api/southbound-holdings?${query.toString()}`, signal)
    return wire.southboundHoldings
  } catch (err) {
    console.warn(`[dsh-trading] fetchSouthboundHoldings ${market}/${symbol} failed:`, err)
    return undefined
  }
}

export interface ActiveBuyHistory {
  symbol: string
  points: readonly {
    date: string
    buySharePct: number
    netSharePct: number
    phase: 'close' | 'manual' | 'live'
    time: string
    source: 'file' | 'live'
  }[]
  live?: { at: string }
}

export async function fetchActiveBuy(market: MarketId, symbol: string, signal?: AbortSignal): Promise<ActiveBuyHistory | undefined> {
  try {
    const query = new URLSearchParams({ market, symbol })
    const wire = await getJson<ActiveBuyHistory & { ok: boolean }>(`/dshtrading/api/active-buy?${query.toString()}`, signal)
    return wire.ok ? wire : undefined
  } catch (err) {
    console.warn(`[dsh-trading] fetchActiveBuy ${market}/${symbol} failed:`, err)
    return undefined
  }
}

/* ------------------------------------------------------------------ */
/* 统一资产台账（Issue #65，契约 §3）：导入持仓 CRUD + staged 待确认区 + FX   */
/* ------------------------------------------------------------------ */

/**
 * 持仓台账快照（staged 待确认区 + holdings 正式区 + revision）。
 * 桥缺席/老部署/失败 → null：imported 源静默降级为空，不报错横幅。
 */
export async function fetchHoldings(): Promise<HoldingsBookSnapshot | null> {
  try {
    const wire = await getJson<{ ok: true; revision: number; staged?: unknown[]; holdings?: unknown[] }>('/dshtrading/api/holdings')
    return {
      revision: typeof wire.revision === 'number' ? wire.revision : 0,
      staged: Array.isArray(wire.staged) ? wire.staged as HoldingsBookSnapshot['staged'] : [],
      holdings: Array.isArray(wire.holdings) ? wire.holdings as HoldingsBookSnapshot['holdings'] : [],
    }
  } catch {
    return null
  }
}

/** 写操作统一 POST/PUT 助手：成功 → revision；业务拒绝/网络失败 → null。 */
async function postHoldingsJson(path: string, method: 'POST' | 'PUT', body: unknown): Promise<{ revision: number; id?: string } | null> {
  try {
    const response = await fetch(path, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    const wire = await response.json().catch(() => ({})) as { ok?: boolean; revision?: number; id?: string; code?: string; message?: string }
    if (!response.ok || wire.ok !== true || typeof wire.revision !== 'number') {
      console.warn('[dsh-trading] holdings write rejected:', wire.code, wire.message)
      return null
    }
    return typeof wire.id === 'string'
      ? { revision: wire.revision, id: wire.id }
      : { revision: wire.revision }
  } catch {
    return null
  }
}

/** staged 待确认区入库（Agent 截图解析的唯一写入口；UI 不直接调，agent 工具走宿主）。 */
export async function stageHoldings(items: NewHoldingInput[]): Promise<number | null> {
  const res = await postHoldingsJson('/dshtrading/api/holdings/stage', 'POST', { items })
  return res?.revision ?? null
}

/** 确认 staged 入账（可带逐条编辑）；返回新 revision。 */
export async function confirmHoldings(ids: string[], edits?: Record<string, Partial<NewHolding>>): Promise<number | null> {
  const res = await postHoldingsJson('/dshtrading/api/holdings/confirm', 'POST', edits === undefined ? { ids } : { ids, edits })
  return res?.revision ?? null
}

/** 丢弃 staged 条目。 */
export async function discardHoldings(ids: string[]): Promise<number | null> {
  const res = await postHoldingsJson('/dshtrading/api/holdings/discard', 'POST', { ids })
  return res?.revision ?? null
}

/** 手动新增一条导入持仓（直入正式区）；成功返回 { revision, id }。 */
export async function addHolding(item: NewHoldingInput): Promise<{ revision: number; id: string } | null> {
  const res = await postHoldingsJson('/dshtrading/api/holdings', 'POST', item)
  return res !== null && typeof res.id === 'string' ? { revision: res.revision, id: res.id } : null
}

/** 编辑一条导入持仓。 */
export async function updateHolding(id: string, patch: Partial<NewHolding>): Promise<number | null> {
  const res = await postHoldingsJson('/dshtrading/api/holdings', 'PUT', { id, patch })
  return res?.revision ?? null
}

/** 删除一条导入持仓（DELETE /holdings?id=）。 */
export async function removeHolding(id: string): Promise<number | null> {
  try {
    const query = new URLSearchParams({ id })
    const response = await fetch(`/dshtrading/api/holdings?${query.toString()}`, {
      method: 'DELETE',
      headers: { accept: 'application/json' },
    })
    if (!response.ok) return null
    const wire = await response.json() as { ok?: boolean; revision?: number }
    return wire.ok === true && typeof wire.revision === 'number' ? wire.revision : null
  } catch {
    return null
  }
}

/**
 * FX 汇率快照（GET /fx?base=；rates[c] = 1 单位 c 折合多少 base）。
 * 桥缺席/失败 → null：聚合引擎降级为「一切不折算 + 未折算分区」。
 */
export async function fetchFx(base: HoldingsBaseCurrency): Promise<FxSnapshot | null> {
  try {
    const query = new URLSearchParams({ base })
    const wire = await getJson<{ ok: true; base: string; rates: Record<string, number>; asOf: number; stale: boolean }>(
      `/dshtrading/api/fx?${query.toString()}`,
    )
    return {
      base: (wire.base === 'CNY' || wire.base === 'HKD' ? wire.base : 'USD') as HoldingsBaseCurrency,
      rates: wire.rates ?? {},
      asOf: typeof wire.asOf === 'number' ? wire.asOf : 0,
      stale: wire.stale === true,
    }
  } catch {
    return null
  }
}

/* ------------------------------------------------------------------ */
/* tradingBridge client 服务（issue #34 / P5）                              */
/* ------------------------------------------------------------------ */

/**
 * 中栏视图包（client-ui-strategies / client-ui-knowledge 及未来的第三方视图）
 * 对桥的唯一依赖面。收口为 cordis client 服务（provide 'tradingBridge'），
 * 原因有二：
 * 1. 插件间协作必须走服务 inject（一切皆插件裁决——client 插件间不得 import
 *    彼此内部模块）；
 * 2. SSE 单例与 fetch 封装留在 shell 内（本模块），多视图包共享同一条
 *    EventSource 连接——各包自开连接会随拆包数量线性堆积。
 *
 * 视图包不 import 本模块；未安装 shell 时 inject 回调不触发，视图静默不注册
 * （可选依赖语义）。
 */
export interface WatchlistPoolSnapshot {
  kind: 'group' | 'watchlist'
  groupName?: string | undefined
  market?: string | undefined
  items: Array<{ market: string; symbol: string; name?: string }>
}

export interface FocusTradeInput {
  market: string
  symbol: string
  name?: string | undefined
  signalDate?: string | undefined
  entryDate: string
  exitDate?: string | undefined
  target?: 'entry' | 'exit' | undefined
}

export interface TradingBridgeExtras {
  getWatchlistPool?: ((preferredMarket?: string) => WatchlistPoolSnapshot) | undefined
  focusChartOnTrade?: ((input: FocusTradeInput) => void) | undefined
  selectInstrument?: ((inst: { market: string; symbol: string; name?: string }) => void) | undefined
  publishStrategyResults?: ((payload: StrategyRightPanelPayload, options?: { openPanel?: boolean | undefined; activeKey?: string | undefined }) => void) | undefined
}

export interface TradingBridgeService extends TradingBridgeExtras {
  fetchKlines: typeof fetchKlines
  fetchCustomStrategies: typeof fetchCustomStrategies
  saveCustomStrategy: typeof saveCustomStrategy
  deleteCustomStrategy: typeof deleteCustomStrategy
  resetStrategy: typeof resetStrategy
  fetchStrategyTombstones: typeof fetchStrategyTombstones
  fetchCustomScreeners: typeof fetchCustomScreeners
  saveCustomScreener: typeof saveCustomScreener
  deleteCustomScreener: typeof deleteCustomScreener
  resetScreener: typeof resetScreener
  scanScreener: typeof scanScreener
  fetchKnowledgeCards: typeof fetchKnowledgeCards
  fetchFundamentals: typeof fetchFundamentals
  fetchNews: typeof fetchNews
  fetchFlash: typeof fetchFlash
  fetchSymbols: typeof fetchSymbols
  subscribeTradingEvents: typeof subscribeTradingEvents
}

/** 服务装配（shell apply 时以本模块函数 provide，零转发成本）。 */
export function createTradingBridgeService(extras?: TradingBridgeExtras): TradingBridgeService {
  return {
    fetchKlines,
    fetchCustomStrategies,
    saveCustomStrategy,
    deleteCustomStrategy,
    resetStrategy,
    fetchStrategyTombstones,
    fetchCustomScreeners,
    saveCustomScreener,
    deleteCustomScreener,
    resetScreener,
    scanScreener,
    fetchKnowledgeCards,
    fetchFundamentals,
    fetchNews,
    fetchFlash,
    fetchSymbols,
    subscribeTradingEvents,
    ...(extras ?? {}),
  }
}

/** 本机通达信的历史流通股本（万股，日期升序）；没有通达信或读取失败时返回 undefined。 */
export async function fetchFloatHistory(symbol: string, signal?: AbortSignal): Promise<readonly FloatShareEvent[] | undefined> {
  try {
    const query = new URLSearchParams({ symbol })
    const wire = await getJson<{ available: boolean; events: FloatShareEvent[] }>(`/dshtrading/api/float-history?${query.toString()}`, signal)
    return wire.available && wire.events.length > 0 ? wire.events : undefined
  } catch {
    return undefined
  }
}

export function fetchAmvRegime(): Promise<AmvHistory> {
  return getJson<AmvHistory>('/dshtrading/api/amv-regime')
}
