/**
 * 策略板块主视图（对齐 docs/design/strategy-tab.md §3.4 与 Z 哥体系升级）。
 *
 * 结构（自上而下，两级分区）：
 *   1. 分区分段控件（选股策略 | 量化策略）
 *   2a. 选股策略 → ScreenerPane（选股器卡 + 参数/扫描池 + 进度 + 命中表）
 *   2b. 量化策略 → 周期分段控件（短线 | 波段 | 长线）+ 策略卡列表（默认收起已删灰卡）
 *       + 参数配置与回测范围（当前股票 | 自选/分组批量，750 根日 K ≈ 近 3 年）
 *       + 结果区：汇总指标卡 + 权益曲线（单股） + 过往交易详情表（含买入触发依据、期间最高浮盈/最大浮亏、一键跳回 K 线定位）
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { createChart, ColorType, AreaSeries, type IChartApi, type ISeriesApi } from 'lightweight-charts'
import {
  strategyParadigms,
  run,
  validateCustomStrategy,
  applyStrategyManagement,
  isBuiltinStrategyId,
  builtinStrategyRecord,
  fmtPrice,
  type StrategyHorizon,
  type StrategyDefinition,
  type BacktestResult,
  type CustomStrategyRecord,
  type StrategySignal,
  type Kline,
} from '@dshtrading/strategies'
import { hasStoredKey, readJson, writeJson, type SelectionState, type StrategyRightPanelPayload } from './shell-faces.ts'
import { IconStrategy } from './icons.tsx'
import { ScreenerPane } from './ScreenerPane.tsx'
import { StrategyEditor, type StrategyEditorSaveInput } from './StrategyEditor.tsx'
import type { StrategyLocaleKey } from './contract.ts'
import {
  strategyName, strategySummary, paramLabel,
  exitReasonText, screenerReason,
} from './strategy-locale.ts'
export { strategyName, strategySummary, paramLabel, exitReasonText } from './strategy-locale.ts'
import css from './StrategyView.module.css'

type StrategySection = 'screener' | 'quant'
type BacktestScope = 'single' | 'pool'

interface StrategyStateStored {
  section?: StrategySection
  scope?: BacktestScope
  strategyId: string
  paramsMap: Record<string, Record<string, number>>
  horizon: StrategyHorizon
}

const STRATEGY_STORE_KEY = 'dshtrading.strategy.v1'
/** 单股/批量统一拉取近 750 根日 K（约 3 年 A 股交易日），给足策略检验样本。 */
const BACKTEST_DAILY_BARS = 750
/** 自选/分组批量回测并发上限。 */
const BATCH_CONCURRENCY = 4

const DEFAULT_STORED: StrategyStateStored = {
  strategyId: 'zt-shaofu-b1',
  paramsMap: {},
  horizon: 'short',
}

function formatPercent(val: number, plus = false): string {
  if (!Number.isFinite(val)) return '--'
  const sign = val > 0 && plus ? '+' : ''
  return `${sign}${val.toFixed(2)}%`
}

function formatNum(val: number, decimals = 2): string {
  if (val === Infinity) return '∞'
  if (!Number.isFinite(val)) return '--'
  return val.toFixed(decimals)
}

const SHANGHAI_DAY_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

function formatMarketDate(timestamp: number, market: string): string {
  if (market === 'cn' || market === 'hk' || market === 'futures') {
    return SHANGHAI_DAY_FMT.format(new Date(timestamp))
  }
  const d = new Date(timestamp)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

export interface EnrichedTradeRow {
  key: string
  status: 'closed' | 'holding' | 'pending'
  market: string
  symbol: string
  name?: string | undefined
  signalDate: string
  entryDate: string
  entryPrice: number
  exitDate?: string | undefined
  exitPrice?: number | undefined
  holdingBars: number
  entryReason: string
  entryReasonKey?: string | undefined
  entryReasonParams?: Readonly<Record<string, string | number>> | undefined
  maxFavorablePct: number
  maxAdversePct: number
  returnPercent: number
  exitReason: string
  exitReasonKey?: string | undefined
  exitReasonParams?: Readonly<Record<string, string | number>> | undefined
  sortTime: number
}

interface BatchBacktestSummary {
  stocksCovered: number
  totalTrades: number
  openCount: number
  winRate: number
  profitFactor: number
  avgReturn: number
  avgMfe: number
  avgMae: number
  /** 相对同期自选/分组等权池的平均超额收益 %（无法构造等权池时为 null） */
  avgExcessReturn: number | null
  /** 平均持仓天数 */
  avgHoldingBars: number
  /** 剔除贡献最大 1 个入场日后的剩余交易平均净收益 %（防单日普涨幻觉） */
  exBestDayAvgReturn: number | null
  trades: EnrichedTradeRow[]
}

/** 批量回测防自欺统计：同窗口等权超额 + 平均持仓天数 + 剔除收益最好1个入场日后的稳健均收益。 */
export function computeBatchAntiIllusionStats(
  closedRows: readonly EnrichedTradeRow[],
  closesBySymbolDate: ReadonlyMap<string, ReadonlyMap<string, number>>,
): {
  avgExcessReturn: number | null
  avgHoldingBars: number
  exBestDayAvgReturn: number | null
} {
  if (closedRows.length === 0) {
    return { avgExcessReturn: null, avgHoldingBars: 0, exBestDayAvgReturn: null }
  }
  const avgHoldingBars = closedRows.reduce((s, r) => s + r.holdingBars, 0) / closedRows.length

  // 1) 同窗口全池等权超额：对每笔交易 (entryDate -> exitDate)，对比池内所有同期有价股票的等权涨跌幅
  let excessSum = 0
  let excessCount = 0
  if (closesBySymbolDate.size >= 2) {
    for (const tr of closedRows) {
      if (!tr.exitDate) continue
      let peerRetSum = 0
      let peerCnt = 0
      for (const dateMap of closesBySymbolDate.values()) {
        const p0 = dateMap.get(tr.entryDate)
        const p1 = dateMap.get(tr.exitDate)
        if (p0 !== undefined && p1 !== undefined && p0 > 0) {
          peerRetSum += ((p1 / p0) - 1) * 100
          peerCnt += 1
        }
      }
      if (peerCnt >= 2) {
        excessSum += tr.returnPercent - peerRetSum / peerCnt
        excessCount += 1
      }
    }
  }
  const avgExcessReturn = excessCount > 0 ? excessSum / excessCount : null

  // 2) 剔除收益贡献最高的 1 个入场日（如 11/27 单日大反弹拉高全盘）
  const dayTotal = new Map<string, number>()
  for (const tr of closedRows) {
    dayTotal.set(tr.entryDate, (dayTotal.get(tr.entryDate) ?? 0) + tr.returnPercent)
  }
  let bestDay: string | null = null
  let bestContrib = 0
  for (const [day, contrib] of dayTotal.entries()) {
    if (contrib > bestContrib) {
      bestContrib = contrib
      bestDay = day
    }
  }
  let exBestDayAvgReturn: number | null = null
  if (bestDay !== null && dayTotal.size > 1) {
    const rest = closedRows.filter((tr) => tr.entryDate !== bestDay)
    if (rest.length > 0) {
      exBestDayAvgReturn = rest.reduce((s, r) => s + r.returnPercent, 0) / rest.length
    }
  } else if (bestDay === null) {
    exBestDayAvgReturn = closedRows.reduce((s, r) => s + r.returnPercent, 0) / closedRows.length
  }

  return { avgExcessReturn, avgHoldingBars, exBestDayAvgReturn }
}

/** 模块级批量回测结果缓存（按 market:strategyId 记忆）：切到 K 线复盘再切回策略页时直接恢复，无需重新扫描自选池。 */
const batchCacheByKey = new Map<string, BatchBacktestSummary>()

function buildBacktestRightPanelPayload(
  strat: StrategyDefinition | null,
  fallbackTitle: string,
  tradeRows: readonly EnrichedTradeRow[],
  t: (key: StrategyLocaleKey, params?: Record<string, unknown>) => string,
): StrategyRightPanelPayload {
  const title = strat !== null ? strategyName(strat, t) : fallbackTitle
  return {
    kind: 'backtest',
    title,
    groupName: title,
    items: tradeRows.map((tr) => {
      const reasonText = screenerReason({
        reason: tr.entryReason,
        ...(tr.entryReasonKey !== undefined ? { reasonKey: tr.entryReasonKey } : {}),
        ...(tr.entryReasonParams !== undefined ? { reasonParams: tr.entryReasonParams } : {}),
      }, t)
      const badge = tr.status === 'pending'
        ? t('sv.trades.statusPendingEntry')
        : formatPercent(tr.returnPercent, true)
      const badgeTone: 'up' | 'down' | 'neutral' = tr.status === 'pending'
        ? 'neutral'
        : (tr.returnPercent >= 0 ? 'up' : 'down')
      const subtitle = tr.status === 'pending'
        ? tr.signalDate
        : `${tr.entryDate} -> ${tr.status === 'holding' ? t('sv.trades.statusHolding') : (tr.exitDate ?? '--')}`
      return {
        key: tr.key,
        market: tr.market,
        symbol: tr.symbol,
        ...(tr.name ? { name: tr.name } : {}),
        badge,
        badgeTone,
        subtitle,
        reason: reasonText,
        signalDate: tr.signalDate,
        entryDate: tr.entryDate,
        ...(tr.status === 'closed' && tr.exitDate ? { exitDate: tr.exitDate } : {}),
      }
    }),
  }
}

/** 从单只股票的 K 线与回测结果提取包含买入依据、期间最高浮盈/最大浮亏及未平仓信号的完整交易明细。 */
export function buildEnrichedTrades(
  bars: readonly Kline[],
  backtest: BacktestResult,
  inst: { market: string; symbol: string; name?: string },
): EnrichedTradeRow[] {
  if (bars.length === 0) return []
  const signalMap = new Map<number, StrategySignal>()
  for (const sig of backtest.signals) {
    if (sig.index >= 0 && sig.index < bars.length) {
      signalMap.set(sig.index, sig)
    }
  }

  const closedRows: EnrichedTradeRow[] = backtest.trades.map((tr, idx) => {
    const entrySig = signalMap.get(tr.entryIndex - 1)
    const signalBar = tr.entryIndex > 0 ? bars[tr.entryIndex - 1] : bars[tr.entryIndex]
    const signalDate = formatMarketDate(entrySig?.time ?? signalBar?.openTime ?? tr.entryTime, inst.market)
    const entryDate = formatMarketDate(tr.entryTime, inst.market)
    const exitDate = formatMarketDate(tr.exitTime, inst.market)

    const sliceEnd = Math.max(tr.entryIndex + 1, tr.exitIndex)
    const holdSlice = bars.slice(tr.entryIndex, sliceEnd)
    let maxHigh = tr.exitPrice
    let minLow = tr.exitPrice
    for (const b of holdSlice) {
      if (b.high > maxHigh) maxHigh = b.high
      if (b.low < minLow) minLow = b.low
    }
    const maxFavorablePct = tr.entryPrice > 0 ? ((maxHigh / tr.entryPrice) - 1) * 100 : 0
    const maxAdversePct = tr.entryPrice > 0 ? ((minLow / tr.entryPrice) - 1) * 100 : 0

    return {
      key: `${inst.symbol}-closed-${tr.entryIndex}-${idx}`,
      status: 'closed',
      market: inst.market,
      symbol: inst.symbol,
      name: inst.name,
      signalDate,
      entryDate,
      entryPrice: tr.entryPrice,
      exitDate,
      exitPrice: tr.exitPrice,
      holdingBars: tr.holdingBars,
      entryReason: entrySig?.reason ?? '--',
      entryReasonKey: entrySig?.reasonKey,
      entryReasonParams: entrySig?.reasonParams,
      maxFavorablePct,
      maxAdversePct,
      returnPercent: tr.returnPercent,
      exitReason: tr.exitReason,
      exitReasonKey: tr.exitReasonKey,
      exitReasonParams: tr.exitReasonParams,
      sortTime: tr.entryTime,
    }
  })

  // 检查最后一笔平仓之后是否仍有未平仓持仓或最后一根 K 线刚触发的新入场信号
  const openRows: EnrichedTradeRow[] = []
  const lastClosed = backtest.trades.length > 0 ? backtest.trades[backtest.trades.length - 1] : undefined
  const scanFrom = lastClosed ? lastClosed.exitIndex : 0
  let openEntrySig: StrategySignal | null = null
  for (let i = scanFrom; i < bars.length; i++) {
    const sig = signalMap.get(i)
    if (!sig) continue
    if (sig.action === 'entry' && openEntrySig === null) {
      openEntrySig = sig
    } else if (sig.action === 'exit' && openEntrySig !== null && i < bars.length - 1) {
      // 若 exit 不在最后一根 bar，则 engine 已在 i+1 平仓，重置
      openEntrySig = null
    }
  }

  if (openEntrySig !== null) {
    const lastBar = bars[bars.length - 1]!
    const sigDate = formatMarketDate(openEntrySig.time, inst.market)
    if (openEntrySig.index === bars.length - 1) {
      openRows.push({
        key: `${inst.symbol}-pending-${openEntrySig.index}`,
        status: 'pending',
        market: inst.market,
        symbol: inst.symbol,
        name: inst.name,
        signalDate: sigDate,
        entryDate: sigDate,
        entryPrice: lastBar.close,
        holdingBars: 0,
        entryReason: openEntrySig.reason,
        entryReasonKey: openEntrySig.reasonKey,
        entryReasonParams: openEntrySig.reasonParams,
        maxFavorablePct: 0,
        maxAdversePct: 0,
        returnPercent: 0,
        exitReason: '',
        sortTime: lastBar.openTime + 1,
      })
    } else {
      const entryIdx = openEntrySig.index + 1
      const entryBar = bars[entryIdx]!
      const ep = entryBar.open
      const holdSlice = bars.slice(entryIdx)
      let maxHigh = ep
      let minLow = ep
      for (const b of holdSlice) {
        if (b.high > maxHigh) maxHigh = b.high
        if (b.low < minLow) minLow = b.low
      }
      const mfe = ep > 0 ? ((maxHigh / ep) - 1) * 100 : 0
      const mae = ep > 0 ? ((minLow / ep) - 1) * 100 : 0
      const unrealPct = ep > 0 ? ((lastBar.close / ep) - 1) * 100 : 0
      openRows.push({
        key: `${inst.symbol}-holding-${entryIdx}`,
        status: 'holding',
        market: inst.market,
        symbol: inst.symbol,
        name: inst.name,
        signalDate: sigDate,
        entryDate: formatMarketDate(entryBar.openTime, inst.market),
        entryPrice: ep,
        exitDate: formatMarketDate(lastBar.openTime, inst.market),
        exitPrice: lastBar.close,
        holdingBars: bars.length - entryIdx,
        entryReason: openEntrySig.reason,
        entryReasonKey: openEntrySig.reasonKey,
        entryReasonParams: openEntrySig.reasonParams,
        maxFavorablePct: mfe,
        maxAdversePct: mae,
        returnPercent: unrealPct,
        exitReason: '',
        sortTime: entryBar.openTime,
      })
    }
  }

  closedRows.sort((a, b) => b.sortTime - a.sortTime)
  return [...openRows, ...closedRows]
}

export type UseStoreState<TState> = <TSelected>(selector: (state: TState) => TSelected) => TSelected

export interface WatchlistPoolInfo {
  kind: 'group' | 'watchlist'
  groupName?: string | undefined
  market?: string | undefined
  items: Array<{ market: string; symbol: string; name?: string }>
}

export interface StrategyViewProps {
  t: (key: StrategyLocaleKey, params?: Record<string, unknown>) => string
  view?: string
  bridge: {
    fetchKlines: (market: string, symbol: string, interval: string, limit: number) => Promise<Kline[]>
    fetchCustomStrategies: () => Promise<Array<{ id: string; title: string; horizon: string; summary: string; paramsJson: string; computeSource: string }>>
    fetchSymbols: (market: string) => Promise<Array<{ symbol: string; name?: string }>>
    subscribeTradingEvents: (handlers: { strategies?: () => void; watchlists?: () => void }) => () => void
    saveCustomStrategy?: ((input: StrategyEditorSaveInput) => Promise<{ ok: true } | { ok: false; reason: string } | null>) | undefined
    deleteCustomStrategy?: ((id: string) => Promise<boolean>) | undefined
    resetStrategy?: ((id: string) => Promise<{ ok: boolean; changed: boolean } | null>) | undefined
    fetchStrategyTombstones?: (() => Promise<string[]>) | undefined
    fetchCustomScreeners?: (() => Promise<Array<Record<string, unknown>>>) | undefined
    saveCustomScreener?: ((input: import('./ScreenerEditor.tsx').ScreenerEditorSaveInput) => Promise<{ ok: true } | { ok: false; reason: string } | null>) | undefined
    deleteCustomScreener?: ((id: string) => Promise<boolean>) | undefined
    resetScreener?: ((id: string) => Promise<{ ok: boolean; changed: boolean } | null>) | undefined
    getWatchlistPool?: ((preferredMarket?: string) => WatchlistPoolInfo) | undefined
    focusChartOnTrade?: ((input: {
      market: string
      symbol: string
      name?: string | undefined
      signalDate?: string | undefined
      entryDate: string
      exitDate?: string | undefined
      target?: 'entry' | 'exit' | undefined
    }) => void) | undefined
    selectInstrument?: ((inst: { market: string; symbol: string; name?: string }) => void) | undefined
    publishStrategyResults?: ((
      payload: StrategyRightPanelPayload,
      options?: { openPanel?: boolean | undefined; activeKey?: string | undefined },
    ) => void) | undefined
  }
  useSelection?: UseStoreState<SelectionState> | undefined
}

export function StrategyView({ t, bridge, useSelection }: StrategyViewProps) {
  const bridgeRef = useRef(bridge)
  if (bridgeRef.current === null) bridgeRef.current = bridge
  const stableBridge = bridgeRef.current

  const selectedInstrument = useSelection ? useSelection((s) => s.instrument) : null
  const [poolVersion, setPoolVersion] = useState(0)
  const poolMarket = selectedInstrument?.market === 'crypto' ? 'crypto' : 'cn'

  const poolSnapshot = useMemo<WatchlistPoolInfo | null>(() => {
    void poolVersion
    if (!stableBridge?.getWatchlistPool) return null
    return stableBridge.getWatchlistPool(poolMarket)
  }, [stableBridge, poolMarket, poolVersion])

  const activeInst = useMemo(() => {
    if (selectedInstrument) return selectedInstrument
    if (poolSnapshot && poolSnapshot.items.length > 0) return poolSnapshot.items[0]!
    if (useSelection || stableBridge?.getWatchlistPool) {
      return { market: 'cn', symbol: '600519.SH' }
    }
    return { market: 'crypto', symbol: 'BTCUSDT' }
  }, [selectedInstrument, poolSnapshot, useSelection, stableBridge])

  const market = activeInst.market
  const symbol = activeInst.symbol
  const symbolName = activeInst.name

  const [stored] = useState<StrategyStateStored>(() => {
    if (!hasStoredKey(STRATEGY_STORE_KEY)) {
      batchCacheByKey.clear()
    }
    return readJson<StrategyStateStored>(STRATEGY_STORE_KEY, DEFAULT_STORED)
  })

  const [section, setSection] = useState<StrategySection>(stored.section === 'screener' ? 'screener' : 'quant')
  const [scope, setScope] = useState<BacktestScope>(stored.scope === 'pool' ? 'pool' : 'single')
  const [horizon, setHorizon] = useState<StrategyHorizon>(stored.horizon ?? 'short')
  const [selectedId, setSelectedId] = useState<string>(stored.strategyId ?? 'zt-shaofu-b1')
  const [paramsMap, setParamsMap] = useState<Record<string, Record<string, number>>>(stored.paramsMap ?? {})
  const [showDeleted, setShowDeleted] = useState(false)

  const [customDefs, setCustomDefs] = useState<StrategyDefinition[]>([])
  const [records, setRecords] = useState<CustomStrategyRecord[]>([])
  const [tombstones, setTombstones] = useState<string[]>([])
  const [reloadKey, setReloadKey] = useState(0)

  useEffect(() => {
    if (stableBridge === undefined) return
    let cancelled = false
    let generation = 0
    const load = async () => {
      const gen = ++generation
      try {
        const rawRecords = await stableBridge.fetchCustomStrategies()
        const defs: StrategyDefinition[] = []
        const validRecords: CustomStrategyRecord[] = []
        for (const record of rawRecords) {
          const res = await validateCustomStrategy(record as never)
          if (res.ok) {
            defs.push(res.definition)
            validRecords.push(res.record)
          }
        }
        const deleted = stableBridge.fetchStrategyTombstones !== undefined
          ? await stableBridge.fetchStrategyTombstones()
          : []
        if (cancelled || gen !== generation) return
        setCustomDefs(defs)
        setRecords(validRecords)
        setTombstones(deleted)
      } catch (e) {
        console.warn('[dsh-trading] failed to load custom strategies:', e)
      }
    }
    void load()
    const unsubscribe = stableBridge.subscribeTradingEvents({
      strategies: () => { void load() },
      watchlists: () => { setPoolVersion((v) => v + 1) },
    })
    return () => { cancelled = true; unsubscribe() }
  }, [stableBridge, reloadKey])

  const allStrategies = useMemo<StrategyDefinition[]>(
    () => applyStrategyManagement(strategyParadigms, customDefs, tombstones),
    [customDefs, tombstones],
  )

  const modifiedIds = useMemo(
    () => new Set(records.map((r) => r.id).filter((id) => isBuiltinStrategyId(id))),
    [records],
  )

  const [editor, setEditor] = useState<{ initial: CustomStrategyRecord | null } | null>(null)

  const horizonStrategies = useMemo(() => {
    return allStrategies.filter((s) => s.horizon === horizon)
  }, [allStrategies, horizon])

  const currentStrategy = useMemo<StrategyDefinition | null>(() => {
    if (allStrategies.length === 0) return null
    return horizonStrategies.find((s) => s.id === selectedId)
      ?? horizonStrategies[0]
      ?? null
  }, [allStrategies, horizonStrategies, selectedId])

  const currentParams = useMemo<Record<string, number>>(() => {
    if (currentStrategy === null) return {}
    const custom = paramsMap[currentStrategy.id] ?? {}
    const res: Record<string, number> = {}
    for (const p of currentStrategy.params) {
      res[p.key] = custom[p.key] ?? p.default
    }
    return res
  }, [currentStrategy, paramsMap])

  const [loading, setLoading] = useState(false)
  const [singleResult, setSingleResult] = useState<{ backtest: BacktestResult; trades: EnrichedTradeRow[] } | null>(null)
  const [batchResult, setBatchResult] = useState<BatchBacktestSummary | null>(null)
  const [batchProgress, setBatchProgress] = useState<{ done: number; total: number } | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const runSeqRef = useRef(0)

  const chartContainerRef = useRef<HTMLDivElement | null>(null)
  const chartApiRef = useRef<IChartApi | null>(null)
  const seriesApiRef = useRef<ISeriesApi<'Area'> | null>(null)

  useEffect(() => {
    const nextState: StrategyStateStored = {
      section,
      scope,
      strategyId: selectedId || currentStrategy?.id || DEFAULT_STORED.strategyId,
      paramsMap,
      horizon,
    }
    writeJson(STRATEGY_STORE_KEY, nextState)
  }, [section, scope, currentStrategy?.id, selectedId, paramsMap, horizon])

  const switchHorizon = (h: StrategyHorizon) => {
    setHorizon(h)
    const firstInHorizon = allStrategies.find((s) => s.horizon === h)
    if (firstInHorizon) {
      setSelectedId(firstInHorizon.id)
    }
  }

  const handleParamChange = (key: string, value: number) => {
    if (currentStrategy === null) return
    setParamsMap((prev) => ({
      ...prev,
      [currentStrategy.id]: {
        ...(prev[currentStrategy.id] ?? {}),
        [key]: value,
      },
    }))
  }

  const forgetLocalParams = (id: string) => {
    setParamsMap((prev) => {
      if (prev[id] === undefined) return prev
      const next = { ...prev }
      delete next[id]
      return next
    })
  }

  const handleDeleteStrategy = async (strat: StrategyDefinition) => {
    if (stableBridge.deleteCustomStrategy === undefined) return
    if (!window.confirm(t('sv.mgmt.confirmDelete'))) return
    await stableBridge.deleteCustomStrategy(strat.id)
    forgetLocalParams(strat.id)
    if (selectedId === strat.id) setSelectedId('')
  }

  const handleRestoreStrategy = async (id: string) => {
    if (stableBridge.resetStrategy === undefined) return
    if (modifiedIds.has(id) && !window.confirm(t('sv.mgmt.confirmRestore'))) return
    const res = await stableBridge.resetStrategy(id)
    if (res !== null && res.ok) forgetLocalParams(id)
  }

  const handleEditStrategy = (strat: StrategyDefinition) => {
    const record = modifiedIds.has(strat.id) || !isBuiltinStrategyId(strat.id)
      ? records.find((r) => r.id === strat.id) ?? null
      : builtinStrategyRecord(strat)
    if (record !== null) setEditor({ initial: record })
  }

  const handleSaveFromEditor = async (input: StrategyEditorSaveInput) => {
    if (stableBridge.saveCustomStrategy === undefined) return null
    return stableBridge.saveCustomStrategy(input)
  }

  const runSingleBacktest = async (strat: StrategyDefinition, params: Record<string, number>) => {
    const seq = ++runSeqRef.current
    setLoading(true)
    setErrorMsg(null)
    try {
      const barsRaw = await stableBridge.fetchKlines(market, symbol, '1d', BACKTEST_DAILY_BARS)
      if (runSeqRef.current !== seq) return
      if (!barsRaw || barsRaw.length === 0) {
        setErrorMsg(t('sv.error.noKlines'))
        setSingleResult(null)
        return
      }
      const klines: Kline[] = barsRaw.map((b) => ({
        openTime: b.openTime,
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
        volume: b.volume,
      }))
      const backtest = run(klines, strat, params)
      const trades = buildEnrichedTrades(klines, backtest, { market, symbol, name: symbolName })
      setSingleResult({ backtest, trades })
    } catch (e) {
      if (runSeqRef.current !== seq) return
      setErrorMsg(`${t('sv.error.failed')}: ${String((e as Error)?.message ?? e)}`)
      setSingleResult(null)
    } finally {
      if (runSeqRef.current === seq) setLoading(false)
    }
  }

  const runPoolBacktest = async (strat: StrategyDefinition, params: Record<string, number>) => {
    const seq = ++runSeqRef.current
    const pool = stableBridge.getWatchlistPool
      ? stableBridge.getWatchlistPool(poolMarket)
      : { kind: 'watchlist' as const, items: (await stableBridge.fetchSymbols(poolMarket)).slice(0, 30).map((s) => ({ market: poolMarket, symbol: s.symbol, name: s.name })) }
    if (runSeqRef.current !== seq) return
    if (pool.items.length === 0) {
      setErrorMsg(t('sv.pool.empty'))
      setBatchResult(null)
      return
    }

    setLoading(true)
    setErrorMsg(null)
    setBatchProgress({ done: 0, total: pool.items.length })

    let cursor = 0
    let done = 0
    let stocksCovered = 0
    const allRows: EnrichedTradeRow[] = []
    const closesBySymbolDate = new Map<string, Map<string, number>>()

    const worker = async () => {
      while (cursor < pool.items.length && runSeqRef.current === seq) {
        const item = pool.items[cursor]!
        cursor += 1
        try {
          const barsRaw = await stableBridge.fetchKlines(item.market, item.symbol, '1d', BACKTEST_DAILY_BARS)
          if (runSeqRef.current !== seq) return
          if (barsRaw && barsRaw.length > 0) {
            const klines: Kline[] = barsRaw.map((b) => ({
              openTime: b.openTime,
              open: b.open,
              high: b.high,
              low: b.low,
              close: b.close,
              volume: b.volume,
            }))
            const dateClose = new Map<string, number>()
            for (const b of klines) {
              dateClose.set(formatMarketDate(b.openTime, item.market), b.close)
            }
            closesBySymbolDate.set(item.symbol, dateClose)
            const bt = run(klines, strat, params)
            stocksCovered += 1
            allRows.push(...buildEnrichedTrades(klines, bt, item))
          }
        } catch {
          /* 单只拉取异常不中断全组回测 */
        }
        done += 1
        if (runSeqRef.current === seq) {
          setBatchProgress({ done, total: pool.items.length })
        }
      }
    }

    try {
      await Promise.all(Array.from({ length: Math.min(BATCH_CONCURRENCY, pool.items.length) }, () => worker()))
      if (runSeqRef.current !== seq) return

      const openRows = allRows.filter((r) => r.status !== 'closed').sort((a, b) => b.sortTime - a.sortTime)
      const closedRows = allRows.filter((r) => r.status === 'closed').sort((a, b) => b.sortTime - a.sortTime)

      const totalTrades = closedRows.length
      let wins = 0
      let grossGain = 0
      let grossLoss = 0
      let sumReturn = 0
      let sumMfe = 0
      let sumMae = 0
      for (const tr of closedRows) {
        if (tr.returnPercent > 0) {
          wins += 1
          grossGain += tr.returnPercent
        } else if (tr.returnPercent < 0) {
          grossLoss += Math.abs(tr.returnPercent)
        }
        sumReturn += tr.returnPercent
        sumMfe += tr.maxFavorablePct
        sumMae += tr.maxAdversePct
      }

      const antiIllusion = computeBatchAntiIllusionStats(closedRows, closesBySymbolDate)
      const summary: BatchBacktestSummary = {
        stocksCovered,
        totalTrades,
        openCount: openRows.length,
        winRate: totalTrades > 0 ? (wins / totalTrades) * 100 : 0,
        profitFactor: grossLoss > 0 ? grossGain / grossLoss : (grossGain > 0 ? Infinity : 0),
        avgReturn: totalTrades > 0 ? sumReturn / totalTrades : 0,
        avgMfe: totalTrades > 0 ? sumMfe / totalTrades : 0,
        avgMae: totalTrades > 0 ? sumMae / totalTrades : 0,
        avgExcessReturn: antiIllusion.avgExcessReturn,
        avgHoldingBars: antiIllusion.avgHoldingBars,
        exBestDayAvgReturn: antiIllusion.exBestDayAvgReturn,
        trades: [...openRows, ...closedRows],
      }
      if (selectedId !== strat.id) {
        setSelectedId(strat.id)
      }
      batchCacheByKey.set(`${poolMarket}:${strat.id}`, summary)
      setBatchResult(summary)
      if (summary.trades.length > 0) {
        stableBridge.publishStrategyResults?.(
          buildBacktestRightPanelPayload(strat, symbol, summary.trades, t),
          { openPanel: false },
        )
      }
    } finally {
      if (runSeqRef.current === seq) {
        setLoading(false)
        setBatchProgress(null)
      }
    }
  }

  const handleRunBacktest = () => {
    if (currentStrategy === null) return
    if (scope === 'pool') {
      void runPoolBacktest(currentStrategy, currentParams)
    } else {
      void runSingleBacktest(currentStrategy, currentParams)
    }
  }

  // 单股模式下：切换左侧股票或切换策略卡时自动计算最新 750 根日 K 回测；
  // 批量模式下：若该策略已有本轮缓存则直接恢复（切去看 K 线再回策略页无需重跑），仅在切换未跑过的策略卡时清空。
  useEffect(() => {
    if (section !== 'quant' || currentStrategy === null) return
    if (scope === 'single') {
      void runSingleBacktest(currentStrategy, currentParams)
    } else {
      setBatchResult(batchCacheByKey.get(`${poolMarket}:${currentStrategy.id}`) ?? null)
      setErrorMsg(null)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [section, scope, market, poolMarket, symbol, currentStrategy?.id])

  // 挂载与更新单股权益曲线图表（深浅色主题自适应网格色）
  useEffect(() => {
    const bt = scope === 'single' ? singleResult?.backtest : null
    if (!chartContainerRef.current || !bt || bt.equity.length === 0) {
      return
    }

    const container = chartContainerRef.current
    if (chartApiRef.current) {
      chartApiRef.current.remove()
      chartApiRef.current = null
    }

    const chart = createChart(container, {
      width: container.clientWidth,
      height: container.clientHeight,
      layout: {
        background: { type: ColorType.Solid, color: 'transparent' },
        textColor: '#8e95a3',
        fontSize: 11,
      },
      grid: {
        vertLines: { color: 'rgba(142, 149, 163, 0.08)' },
        horzLines: { color: 'rgba(142, 149, 163, 0.08)' },
      },
      timeScale: {
        borderColor: 'rgba(142, 149, 163, 0.18)',
        timeVisible: false,
      },
      rightPriceScale: {
        borderColor: 'rgba(142, 149, 163, 0.18)',
      },
    })

    const isPositive = bt.metrics.totalReturn >= 0
    const areaSeries = chart.addSeries(AreaSeries, {
      topColor: isPositive ? 'rgba(230, 69, 69, 0.35)' : 'rgba(43, 164, 113, 0.35)',
      bottomColor: isPositive ? 'rgba(230, 69, 69, 0.02)' : 'rgba(43, 164, 113, 0.02)',
      lineColor: isPositive ? '#e64545' : '#2ba471',
      lineWidth: 2,
    })

    const chartData = bt.equity.map((pt) => ({
      time: Math.floor(pt.time / 1000) as unknown as string,
      value: pt.equity,
    }))

    areaSeries.setData(chartData as never)
    chart.timeScale().fitContent()

    chartApiRef.current = chart
    seriesApiRef.current = areaSeries

    const handleResize = () => {
      if (chartContainerRef.current && chartApiRef.current) {
        chartApiRef.current.applyOptions({
          width: chartContainerRef.current.clientWidth,
          height: chartContainerRef.current.clientHeight,
        })
      }
    }
    window.addEventListener('resize', handleResize)

    return () => {
      window.removeEventListener('resize', handleResize)
      chart.remove()
      chartApiRef.current = null
      seriesApiRef.current = null
    }
  }, [singleResult, section, scope])

  const mgmtAvailable = stableBridge.deleteCustomStrategy !== undefined
    && stableBridge.saveCustomStrategy !== undefined
    && stableBridge.resetStrategy !== undefined

  const tombstonedStrategies = useMemo<StrategyDefinition[]>(() => {
    if (!mgmtAvailable) return []
    return strategyParadigms.filter((d) => tombstones.includes(d.id))
  }, [tombstones, mgmtAvailable])

  const canJumpChart = stableBridge.focusChartOnTrade !== undefined || stableBridge.publishStrategyResults !== undefined
  const jumpToTrade = (tr: EnrichedTradeRow, target: 'entry' | 'exit' = 'entry') => {
    const activeTrades = scope === 'pool' ? (batchResult?.trades ?? [tr]) : (singleResult?.trades ?? [tr])
    stableBridge.publishStrategyResults?.(
      buildBacktestRightPanelPayload(currentStrategy, symbol, activeTrades, t),
      { openPanel: true, activeKey: tr.key },
    )
    stableBridge.focusChartOnTrade?.({
      market: tr.market,
      symbol: tr.symbol,
      name: tr.name,
      signalDate: tr.signalDate,
      entryDate: tr.entryDate,
      exitDate: tr.status === 'closed' ? tr.exitDate : undefined,
      target,
    })
  }

  const poolDisplayText = useMemo(() => {
    if (!poolSnapshot) return `${market.toUpperCase()}`
    if (poolSnapshot.kind === 'group' && poolSnapshot.groupName) {
      return t('sv.pool.groupLabel', { name: poolSnapshot.groupName, count: poolSnapshot.items.length })
    }
    return t('sv.pool.watchlistLabel', { count: poolSnapshot.items.length })
  }, [poolSnapshot, market, t])

  const renderTradesTable = (rows: EnrichedTradeRow[]) => (
    <div className={css.tableSection}>
      <div className={css.tableTitle}>
        {t('sv.trades.title')} ({rows.length} {t('sv.metrics.tradeUnit')})
      </div>
      <div className={css.tradesTableWrapper}>
        <table className={css.tradesTable}>
          <thead>
            <tr>
              <th>{t('sv.trades.col.stock')}</th>
              <th>{t('sv.trades.col.signalDate')}</th>
              <th>{t('sv.trades.col.entry')}</th>
              <th>{t('sv.trades.col.exit')}</th>
              <th>{t('sv.trades.holdingBars')}</th>
              <th>{t('sv.trades.col.entryReason')}</th>
              <th>{t('sv.trades.col.excursion')}</th>
              <th>{t('sv.trades.netReturn')}</th>
              <th>{t('sv.trades.exitReason')}</th>
              {canJumpChart && <th>{t('sv.trades.col.action')}</th>}
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td colSpan={canJumpChart ? 10 : 9} className={css.tableEmptyCell}>
                  {t('sv.trades.empty')}
                </td>
              </tr>
            ) : (
              rows.map((tr) => {
                const entryTriggerText = screenerReason({
                  reason: tr.entryReason,
                  ...(tr.entryReasonKey !== undefined ? { reasonKey: tr.entryReasonKey } : {}),
                  ...(tr.entryReasonParams !== undefined ? { reasonParams: tr.entryReasonParams } : {}),
                }, t)
                return (
                  <tr
                    key={tr.key}
                    className={canJumpChart ? css.tradeRowInteractive : undefined}
                    title={canJumpChart ? t('sv.trades.jumpHint') : undefined}
                    onClick={canJumpChart ? () => jumpToTrade(tr, 'entry') : undefined}
                  >
                    <td className={css.stockCell}>
                      <span className={css.stockName}>{tr.name ?? tr.symbol}</span>
                      {tr.name && <span className={css.stockCode}>{tr.symbol}</span>}
                    </td>
                    <td>{tr.signalDate}</td>
                    <td>
                      <div className={css.priceStack}>
                        {tr.status === 'pending' ? (
                          <>
                            <span className={css.openBadge}>{t('sv.trades.statusPendingEntry')}</span>
                            <span className={css.subPrice}>{t('sv.trades.refClose', { price: fmtPrice(tr.entryPrice) })}</span>
                          </>
                        ) : (
                          <>
                            {canJumpChart ? (
                              <button
                                type="button"
                                className={css.dateJumpBtn}
                                onClick={(e) => { e.stopPropagation(); jumpToTrade(tr, 'entry') }}
                              >
                                {tr.entryDate}
                              </button>
                            ) : (
                              <span>{tr.entryDate}</span>
                            )}
                            <span className={css.subPrice}>{fmtPrice(tr.entryPrice)}</span>
                          </>
                        )}
                      </div>
                    </td>
                    <td>
                      <div className={css.priceStack}>
                        {tr.status === 'pending' ? (
                          <span className={css.subPrice}>--</span>
                        ) : tr.status === 'holding' ? (
                          <>
                            <span className={css.openBadge}>{t('sv.trades.statusHolding')}</span>
                            {tr.exitPrice !== undefined && (
                              <span className={css.subPrice}>{t('sv.trades.latestClose', { price: fmtPrice(tr.exitPrice) })}</span>
                            )}
                          </>
                        ) : (
                          <>
                            {canJumpChart && tr.exitDate ? (
                              <button
                                type="button"
                                className={css.dateJumpBtn}
                                onClick={(e) => { e.stopPropagation(); jumpToTrade(tr, 'exit') }}
                              >
                                {tr.exitDate}
                              </button>
                            ) : (
                              <span>{tr.exitDate ?? '--'}</span>
                            )}
                            <span className={css.subPrice}>{tr.exitPrice !== undefined ? fmtPrice(tr.exitPrice) : '--'}</span>
                          </>
                        )}
                      </div>
                    </td>
                    <td>{tr.status === 'pending' ? '--' : t('sv.trades.daysUnit', { days: tr.holdingBars })}</td>
                    <td className={css.reasonCell} title={entryTriggerText}>{entryTriggerText}</td>
                    <td className={css.excursionCell}>
                      {tr.status === 'pending' ? (
                        '--'
                      ) : (
                        <>
                          <span className={css.trendUp}>{formatPercent(tr.maxFavorablePct, true)}</span>
                          <span className={css.excursionSep}>/</span>
                          <span className={css.trendDown}>{formatPercent(tr.maxAdversePct, true)}</span>
                        </>
                      )}
                    </td>
                    <td className={tr.returnPercent >= 0 ? css.trendUp : css.trendDown}>
                      {tr.status === 'pending' ? '--' : formatPercent(tr.returnPercent, true)}
                    </td>
                    <td className={css.reasonCell}>
                      {tr.status === 'pending'
                        ? t('sv.trades.statusPendingEntry')
                        : tr.status === 'holding'
                          ? t('sv.trades.statusHolding')
                          : exitReasonText(tr, t)}
                    </td>
                    {canJumpChart && (
                      <td>
                        <button
                          type="button"
                          className={css.jumpChartBtn}
                          onClick={(e) => { e.stopPropagation(); jumpToTrade(tr, 'entry') }}
                        >
                          {t('sv.trades.jumpChart')}
                        </button>
                      </td>
                    )}
                  </tr>
                )
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  )

  return (
    <div className={css.root} data-dshtrading-strategy-view="">
      {/* 1. 分区分段控件（选股策略 | 量化策略） */}
      <div className={css.header}>
        <div className={css.horizonSelector} role="tablist">
          <button
            type="button"
            className={css.horizonBtn}
            data-active={section === 'screener' ? 'true' : undefined}
            onClick={() => setSection('screener')}
          >
            {t('sv.section.screener')}
          </button>
          <button
            type="button"
            className={css.horizonBtn}
            data-active={section === 'quant' ? 'true' : undefined}
            onClick={() => setSection('quant')}
          >
            {t('sv.section.quant')}
          </button>
        </div>

        {section === 'quant' && (
          <>
            {/* 2b-1. 周期分段 + 已隐藏内置折叠开关 + 新建策略 */}
            <div className={css.mgmtRow}>
              <div className={css.horizonSelector} role="tablist">
                <button
                  type="button"
                  className={css.horizonBtn}
                  data-active={horizon === 'short' ? 'true' : undefined}
                  onClick={() => switchHorizon('short')}
                >
                  {t('sv.horizon.short')}
                </button>
                <button
                  type="button"
                  className={css.horizonBtn}
                  data-active={horizon === 'swing' ? 'true' : undefined}
                  onClick={() => switchHorizon('swing')}
                >
                  {t('sv.horizon.swing')}
                </button>
                <button
                  type="button"
                  className={css.horizonBtn}
                  data-active={horizon === 'long' ? 'true' : undefined}
                  onClick={() => switchHorizon('long')}
                >
                  {t('sv.horizon.long')}
                </button>
              </div>
              {mgmtAvailable && (
                <div className={css.mgmtActions}>
                  {tombstonedStrategies.length > 0 && (
                    <button
                      type="button"
                      className={css.toggleDeletedBtn}
                      onClick={() => setShowDeleted((v) => !v)}
                    >
                      {t(showDeleted ? 'sv.mgmt.hideDeleted' : 'sv.mgmt.showDeleted', { count: tombstonedStrategies.length })}
                    </button>
                  )}
                  <button type="button" className={css.newStrategyBtn} onClick={() => setEditor({ initial: null })}>
                    + {t('sv.mgmt.new')}
                  </button>
                </div>
              )}
            </div>

            {/* 策略卡片（默认只展示启用策略；展开后才显示已删内置灰卡） */}
            <div className={css.strategyCards}>
              {horizonStrategies.map((strat) => {
                const modified = modifiedIds.has(strat.id)
                const builtin = isBuiltinStrategyId(strat.id)
                return (
                  <div
                    key={strat.id}
                    className={css.strategyCard}
                    data-active={strat.id === currentStrategy?.id ? 'true' : undefined}
                    onClick={() => setSelectedId(strat.id)}
                  >
                    <div className={css.cardTitleRow}>
                      <span className={css.cardTitle}>{strategyName(strat, t)}</span>
                      <span
                        className={css.cardBadge}
                        data-kind={modified ? 'modified' : builtin ? 'builtin' : 'custom'}
                      >
                        {t(modified ? 'sv.mgmt.badge.modified' : builtin ? 'sv.mgmt.badge.builtin' : 'sv.mgmt.badge.custom')}
                      </span>
                    </div>
                    <div className={css.cardSummary}>{strategySummary(strat, t)}</div>
                    {mgmtAvailable && (
                      <div className={css.cardActions} onClick={(e) => e.stopPropagation()}>
                        <button type="button" className={css.cardActionBtn} onClick={() => handleEditStrategy(strat)}>
                          {t('sv.mgmt.edit')}
                        </button>
                        {builtin && modified && (
                          <button type="button" className={css.cardActionBtn} onClick={() => { void handleRestoreStrategy(strat.id) }}>
                            {t('sv.mgmt.restore')}
                          </button>
                        )}
                        <button
                          type="button"
                          className={css.cardActionBtn}
                          data-danger="true"
                          onClick={() => { void handleDeleteStrategy(strat) }}
                        >
                          {t('sv.mgmt.delete')}
                        </button>
                      </div>
                    )}
                  </div>
                )
              })}
              {showDeleted && tombstonedStrategies.map((strat) => (
                <div key={strat.id} className={css.strategyCard} data-deleted="true">
                  <div className={css.cardTitleRow}>
                    <span className={css.cardTitle}>{strategyName(strat, t)}</span>
                    <span className={css.cardBadge} data-kind="deleted">{t('sv.mgmt.deleted')}</span>
                  </div>
                  <div className={css.cardSummary}>{strategySummary(strat, t)}</div>
                  <div className={css.cardActions} onClick={(e) => e.stopPropagation()}>
                    <button type="button" className={css.cardActionBtn} onClick={() => { void handleRestoreStrategy(strat.id) }}>
                      {t('sv.mgmt.restore')}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </>
        )}
      </div>

      {section === 'screener' ? (
        <ScreenerPane t={t} market={market} bridge={stableBridge} />
      ) : allStrategies.length === 0 ? (
        <div className={css.emptyState}>
          <div className={css.emptyIcon}>
            <IconStrategy size={36} />
          </div>
          <div>{t('sv.mgmt.rosterEmpty')}</div>
        </div>
      ) : currentStrategy === null ? (
        <div className={css.emptyState}>
          <div className={css.emptyIcon}>
            <IconStrategy size={36} />
          </div>
          <div>{t('sv.horizon.empty')}</div>
        </div>
      ) : (
        <>
          {/* 2b-2. 回测范围 + 参数调节 + 运行条 */}
          <div className={css.configBar}>
            <div className={css.horizonSelector} role="tablist">
              <button
                type="button"
                className={css.horizonBtn}
                data-active={scope === 'single' ? 'true' : undefined}
                onClick={() => setScope('single')}
              >
                {t('sv.scope.single')}
              </button>
              <button
                type="button"
                className={css.horizonBtn}
                data-active={scope === 'pool' ? 'true' : undefined}
                onClick={() => setScope('pool')}
              >
                {t('sv.scope.pool')}
              </button>
            </div>

            {currentStrategy.params.map((p) => (
              <div key={p.key} className={css.paramGroup}>
                <label className={css.paramLabel}>{paramLabel(currentStrategy, p, t)}:</label>
                <input
                  type="number"
                  className={css.paramInput}
                  min={p.min}
                  max={p.max}
                  step={p.step}
                  value={currentParams[p.key] ?? p.default}
                  onChange={(e) => {
                    const numVal = parseFloat(e.target.value)
                    if (!Number.isNaN(numVal)) {
                      handleParamChange(p.key, numVal)
                    }
                  }}
                />
              </div>
            ))}

            <div className={css.paramGroup}>
              <span className={css.paramLabel}>{t('sv.symbolLabel')}</span>
              <span className={css.symbolValue}>
                {scope === 'single'
                  ? `${symbolName ? `${symbolName} ` : ''}${symbol} ${t('sv.intervalDailyWindow', { bars: BACKTEST_DAILY_BARS })}`
                  : `${poolDisplayText} ${t('sv.intervalDailyWindow', { bars: BACKTEST_DAILY_BARS })}`}
              </span>
            </div>

            <button
              type="button"
              className={css.runBtn}
              disabled={loading}
              onClick={handleRunBacktest}
            >
              {loading
                ? (batchProgress
                    ? t('sv.pool.progress', { done: batchProgress.done, total: batchProgress.total })
                    : t('sv.running'))
                : (scope === 'pool' ? t('sv.runPool') : t('sv.run'))}
            </button>
          </div>

          {errorMsg && (
            <div className={css.errorMessage}>
              {errorMsg}
            </div>
          )}

          {/* 3. 回测结果展示区 */}
          {scope === 'single' ? (
            singleResult ? (
              <>
                <div className={css.metricsGrid}>
                  <div className={css.metricCard}>
                    <span className={css.metricLabel}>{t('sv.metrics.totalReturn')}</span>
                    <span className={`${css.metricValue} ${singleResult.backtest.metrics.totalReturn >= 0 ? css.trendUp : css.trendDown}`}>
                      {formatPercent(singleResult.backtest.metrics.totalReturn, true)}
                    </span>
                  </div>
                  <div className={css.metricCard}>
                    <span className={css.metricLabel}>{t('sv.metrics.cagr')}</span>
                    <span className={`${css.metricValue} ${singleResult.backtest.metrics.cagr >= 0 ? css.trendUp : css.trendDown}`}>
                      {formatPercent(singleResult.backtest.metrics.cagr, true)}
                    </span>
                  </div>
                  <div className={css.metricCard}>
                    <span className={css.metricLabel}>{t('sv.metrics.maxDrawdown')}</span>
                    <span className={`${css.metricValue} ${css.trendDown}`}>
                      {formatPercent(singleResult.backtest.metrics.maxDrawdown)}
                    </span>
                  </div>
                  <div className={css.metricCard}>
                    <span className={css.metricLabel}>{t('sv.metrics.sharpe')}</span>
                    <span className={css.metricValue}>{formatNum(singleResult.backtest.metrics.sharpe)}</span>
                  </div>
                  <div className={css.metricCard}>
                    <span className={css.metricLabel}>{t('sv.metrics.winRate')}</span>
                    <span className={css.metricValue}>{formatPercent(singleResult.backtest.metrics.winRate)}</span>
                  </div>
                  <div className={css.metricCard}>
                    <span className={css.metricLabel}>{t('sv.metrics.profitFactor')}</span>
                    <span className={css.metricValue}>{formatNum(singleResult.backtest.metrics.profitFactor)}</span>
                  </div>
                  <div className={css.metricCard}>
                    <span className={css.metricLabel}>{t('sv.metrics.tradeCount')}</span>
                    <span className={css.metricValue}>
                      {singleResult.backtest.metrics.tradeCount} {t('sv.metrics.tradeUnit')}
                    </span>
                  </div>
                  <div className={css.metricCard}>
                    <span className={css.metricLabel}>{t('sv.metrics.exposure')}</span>
                    <span className={css.metricValue}>{formatPercent(singleResult.backtest.metrics.exposure)}</span>
                  </div>
                  <div className={css.metricCard}>
                    <span className={css.metricLabel}>{t('sv.metrics.excessReturn')}</span>
                    <span className={`${css.metricValue} ${(singleResult.backtest.metrics.excessReturn ?? 0) >= 0 ? css.trendUp : css.trendDown}`}>
                      {singleResult.backtest.metrics.excessReturn !== undefined
                        ? formatPercent(singleResult.backtest.metrics.excessReturn, true)
                        : '--'}
                    </span>
                  </div>
                  <div className={css.metricCard}>
                    <span className={css.metricLabel}>{t('sv.metrics.expectancy')}</span>
                    <span className={`${css.metricValue} ${(singleResult.backtest.metrics.expectancy ?? 0) >= 0 ? css.trendUp : css.trendDown}`}>
                      {singleResult.backtest.metrics.expectancy !== undefined
                        ? `${formatPercent(singleResult.backtest.metrics.expectancy, true)} / ${formatNum(singleResult.backtest.metrics.avgHoldingBars ?? 0, 1)}d`
                        : '--'}
                    </span>
                  </div>
                  <div className={css.metricCard}>
                    <span className={css.metricLabel}>{t('sv.metrics.exBestDay')}</span>
                    <span className={`${css.metricValue} ${(singleResult.backtest.metrics.exBestDayReturn ?? 0) >= 0 ? css.trendUp : css.trendDown}`}>
                      {singleResult.backtest.metrics.exBestDayReturn !== undefined
                        ? formatPercent(singleResult.backtest.metrics.exBestDayReturn, true)
                        : '--'}
                    </span>
                  </div>
                </div>

                <div className={css.chartContainer}>
                  <div ref={chartContainerRef} className={css.chartWrapper} />
                </div>

                {renderTradesTable(singleResult.trades)}
              </>
            ) : (
              <div className={css.emptyState}>
                <div className={css.emptyIcon}>
                  <IconStrategy size={36} />
                </div>
                <div>{loading ? t('sv.running') : t('sv.empty.hint')}</div>
              </div>
            )
          ) : (
            batchResult ? (
              <>
                <div className={css.metricsGrid}>
                  <div className={css.metricCard}>
                    <span className={css.metricLabel}>{t('sv.batch.stocksCovered')}</span>
                    <span className={css.metricValue}>
                      {batchResult.stocksCovered} {t('sv.batch.stockUnit')}
                    </span>
                  </div>
                  <div className={css.metricCard}>
                    <span className={css.metricLabel}>{t('sv.metrics.tradeCount')}</span>
                    <span className={css.metricValue}>
                      {batchResult.totalTrades} {t('sv.metrics.tradeUnit')}
                    </span>
                  </div>
                  <div className={css.metricCard}>
                    <span className={css.metricLabel}>{t('sv.batch.openSignals')}</span>
                    <span className={css.metricValue}>
                      {batchResult.openCount} {t('sv.metrics.tradeUnit')}
                    </span>
                  </div>
                  <div className={css.metricCard}>
                    <span className={css.metricLabel}>{t('sv.metrics.winRate')}</span>
                    <span className={css.metricValue}>{formatPercent(batchResult.winRate)}</span>
                  </div>
                  <div className={css.metricCard}>
                    <span className={css.metricLabel}>{t('sv.metrics.profitFactor')}</span>
                    <span className={css.metricValue}>{formatNum(batchResult.profitFactor)}</span>
                  </div>
                  <div className={css.metricCard}>
                    <span className={css.metricLabel}>{t('sv.batch.avgReturn')}</span>
                    <span className={`${css.metricValue} ${batchResult.avgReturn >= 0 ? css.trendUp : css.trendDown}`}>
                      {formatPercent(batchResult.avgReturn, true)}
                    </span>
                  </div>
                  <div className={css.metricCard}>
                    <span className={css.metricLabel}>{t('sv.batch.avgMfe')}</span>
                    <span className={`${css.metricValue} ${css.trendUp}`}>
                      {formatPercent(batchResult.avgMfe, true)}
                    </span>
                  </div>
                  <div className={css.metricCard}>
                    <span className={css.metricLabel}>{t('sv.batch.avgMae')}</span>
                    <span className={`${css.metricValue} ${css.trendDown}`}>
                      {formatPercent(batchResult.avgMae, true)}
                    </span>
                  </div>
                  <div className={css.metricCard}>
                    <span className={css.metricLabel}>{t('sv.batch.avgExcess')}</span>
                    <span className={`${css.metricValue} ${(batchResult.avgExcessReturn ?? 0) >= 0 ? css.trendUp : css.trendDown}`}>
                      {batchResult.avgExcessReturn !== null ? formatPercent(batchResult.avgExcessReturn, true) : '--'}
                    </span>
                  </div>
                  <div className={css.metricCard}>
                    <span className={css.metricLabel}>{t('sv.batch.avgHolding')}</span>
                    <span className={css.metricValue}>
                      {batchResult.totalTrades > 0 ? t('sv.trades.daysUnit', { days: formatNum(batchResult.avgHoldingBars, 1) }) : '--'}
                    </span>
                  </div>
                  <div className={css.metricCard}>
                    <span className={css.metricLabel}>{t('sv.batch.exBestDay')}</span>
                    <span className={`${css.metricValue} ${(batchResult.exBestDayAvgReturn ?? 0) >= 0 ? css.trendUp : css.trendDown}`}>
                      {batchResult.exBestDayAvgReturn !== null ? formatPercent(batchResult.exBestDayAvgReturn, true) : '--'}
                    </span>
                  </div>
                </div>

                {renderTradesTable(batchResult.trades)}
              </>
            ) : (
              <div className={css.emptyState}>
                <div className={css.emptyIcon}>
                  <IconStrategy size={36} />
                </div>
                <div>
                  {loading && batchProgress
                    ? t('sv.pool.progress', { done: batchProgress.done, total: batchProgress.total })
                    : t('sv.pool.emptyHint')}
                </div>
              </div>
            )
          )}
        </>
      )}

      {editor !== null && (
        <StrategyEditor
          t={t}
          initial={editor.initial}
          onSave={handleSaveFromEditor}
          onSaved={() => setReloadKey((k) => k + 1)}
          onClose={() => setEditor(null)}
        />
      )}
    </div>
  )
}
