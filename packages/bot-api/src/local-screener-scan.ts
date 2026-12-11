/**
 * A 股本地批量选股引擎（Node 后端直读通达信 .day + daily-bars 增量 + gbbq 流通股本/复权）：
 *
 * 为什么比前端逐只扫描快几十倍：
 * 1. 全程只读本机磁盘，零网络请求；每只 .day 只读末尾 500 根（16KB），64 路并发读盘；
 * 2. 按 (通达信指数文件版本 + daily-bars 增量版本) 在内存缓存全市场前复权快照，首次约 1~2 秒，
 *    之后切策略/改参数/切板块重复扫描仅需 50~200 毫秒；
 * 3. 原版 Z 哥三大公式（知行超级B1 / 金砖共振小4 / 金砖修正）直接走原生向量化函数，
 *    其余自定义 JS 选股器在单个复用 vm 上下文内编译一次、批量执行，彻底消除每只新建 Web Worker 的开销。
 */

import { open, readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import vm from 'node:vm'
import type { Kline } from '@dshtrading/api'
import { screenerParadigms, type CustomScreenerRecord } from '@dshtrading/strategies'
import { tdxDir } from './local-data-config.ts'
import { readAllLocalGbbq, type FloatShareEvent } from './local-gbbq.ts'
import {
  decodeDayFile,
  forwardAdjust,
  isAShareEtf,
  isAShareStock,
  loadDailyBarsOverlay,
  mergeOverlayBars,
  toKlines,
  type RawDayBar,
} from './local-klines.ts'
import { evaluateNativeZtScreener, NATIVE_ZT_SCREENER_IDS, type ZtBarsInput } from './zt-screener-formulas.ts'

const RECORD_SIZE = 32
const TAIL_BARS = 500
const MIN_BARS = 30
const CN_MAIN_BOARD_RE = /^(60[0135]\d{3}\.SH|00[0123]\d{3}\.SZ)$/i
const TNF_HEADER = 50
const TNF_RECORD = 360
const TNF_NAME_OFFSET = 31
const TNF_FILES: ReadonlyArray<readonly [market: 'sh' | 'sz' | 'bj', file: string]> = [
  ['sh', 'shs.tnf'],
  ['sz', 'szs.tnf'],
  ['bj', 'bjs.tnf'],
]

export type ScreenerScanScope = 'main' | 'all' | 'pool'

export interface ScreenerScanRequest {
  screenerId: string
  market?: string | undefined
  scope?: ScreenerScanScope | undefined
  scanLimit?: number | undefined
  params?: Record<string, number> | undefined
  symbols?: Array<{ market?: string; symbol: string; name?: string }> | undefined
}

export interface ScreenerScanHit {
  market: string
  symbol: string
  name?: string
  date: string
  price: number
  metrics: Record<string, number>
  reason: string
  reasonKey?: string
  reasonParams?: Record<string, string | number>
}

export interface ScreenerScanResult {
  ok: true
  screenerId: string
  dataDate: string
  universeSize: number
  scanned: number
  failed: number
  elapsedMs: number
  cached: boolean
  hits: ScreenerScanHit[]
}

interface PreparedStock {
  key: string // sh600519
  symbol: string // 600519.SH
  code: string // 600519
  name?: string
  lastDate: number
  lastAmount: number
  lastClose: number
  klines: Kline[]
  ztInput: ZtBarsInput
}

interface MarketSnapshot {
  version: string
  maxDate: number
  /** 按最近一日成交额降序排列（与 readLocalCnSymbols 排序一致） */
  stocks: PreparedStock[]
  bySymbol: Map<string, PreparedStock>
}

let snapshotCache: { data: MarketSnapshot; loadedAt: number } | undefined
let snapshotLoading: Promise<MarketSnapshot | null> | undefined

function isStStockName(name: string): boolean {
  return name.includes('ST') || name.endsWith('退') || name.startsWith('退市')
}

function formatDateDash(ymd: number): string {
  const y = Math.floor(ymd / 10000)
  const m = Math.floor((ymd / 100) % 100)
  const d = ymd % 100
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

async function readTnfNames(root: string): Promise<Map<string, string>> {
  const names = new Map<string, string>()
  const decoder = new TextDecoder('gbk')
  for (const [market, filename] of TNF_FILES) {
    let raw: Buffer
    try {
      raw = await readFile(join(root, 'T0002', 'hq_cache', filename))
    } catch {
      continue
    }
    for (let off = TNF_HEADER; off + TNF_RECORD <= raw.length; off += TNF_RECORD) {
      const code = raw.subarray(off, off + 6).toString('ascii')
      if (!/^\d{6}$/.test(code)) continue
      const nameSlice = raw.subarray(off + TNF_NAME_OFFSET, off + TNF_RECORD)
      const nul = nameSlice.indexOf(0)
      const bytes = nul >= 0 ? nameSlice.subarray(0, nul) : nameSlice
      const decoded = decoder.decode(bytes).replace(/\s+/g, '')
      if (decoded) names.set(`${market}${code}`, decoded)
    }
  }
  return names
}

/** 计算每根 K 线对应的流通股本（万股），口径与 Python float_shares_on 完全一致。 */
function computeFloatSharesSeries(dates: readonly number[], events: readonly FloatShareEvent[] | undefined): Float64Array | null {
  if (!events || events.length === 0) return null
  const n = dates.length
  const out = new Float64Array(n)
  const firstBefore = events[0]!.before > 0 ? events[0]!.before : events[0]!.after
  let ei = 0
  for (let i = 0; i < n; i++) {
    const d = dates[i]!
    while (ei < events.length && events[ei]!.date <= d) ei += 1
    const shares = ei > 0 ? events[ei - 1]!.after : firstBefore
    out[i] = shares > 0 ? shares : NaN
  }
  return out
}

function buildZtInput(code: string, bars: readonly RawDayBar[], floatEvents: readonly FloatShareEvent[] | undefined): ZtBarsInput {
  const n = bars.length
  const O = new Float64Array(n)
  const H = new Float64Array(n)
  const L = new Float64Array(n)
  const C = new Float64Array(n)
  const V = new Float64Array(n)
  const dates: number[] = new Array(n)
  for (let i = 0; i < n; i++) {
    const bar = bars[i]!
    O[i] = bar.open
    H[i] = bar.high
    L[i] = bar.low
    C[i] = bar.close
    V[i] = bar.volume
    dates[i] = bar.date
  }
  const shares = computeFloatSharesSeries(dates, floatEvents)
  const floatMv = new Float64Array(n)
  const turnover = new Float64Array(n)
  floatMv.fill(NaN)
  turnover.fill(NaN)
  if (shares !== null) {
    const latestShares = shares[n - 1]!
    const hasLatest = Number.isFinite(latestShares) && latestShares > 0
    for (let i = 0; i < n; i++) {
      const s = shares[i]!
      if (hasLatest) floatMv[i] = C[i]! * latestShares * 10000
      if (Number.isFinite(s) && s > 0) turnover[i] = V[i]! / s
    }
  }
  return { code, O, H, L, C, V, floatMv, turnover }
}

async function computeSnapshotVersion(root: string, overlayVersion: string): Promise<string> {
  let idxSig = ''
  try {
    const st = await stat(join(root, 'vipdoc', 'sh', 'lday', 'sh000001.day'))
    idxSig = `${st.size}:${Math.trunc(st.mtimeMs)}`
  } catch {
    idxSig = 'missing'
  }
  return `${root}|${idxSig}|${overlayVersion}`
}

async function loadMarketSnapshot(): Promise<{ snapshot: MarketSnapshot; cached: boolean } | null> {
  const root = tdxDir()
  if (root === undefined) return null
  const overlay = await loadDailyBarsOverlay()
  const version = await computeSnapshotVersion(root, overlay.version)

  if (snapshotCache && snapshotCache.data.version === version) {
    return { snapshot: snapshotCache.data, cached: true }
  }

  if (snapshotLoading !== undefined) {
    const waited = await snapshotLoading
    if (waited && waited.version === version) return { snapshot: waited, cached: true }
  }

  snapshotLoading = (async (): Promise<MarketSnapshot | null> => {
    const [names, gbbq] = await Promise.all([readTnfNames(root), readAllLocalGbbq()])
    if (gbbq === null) return null

    const files: Array<{ key: string; code: string; market: 'sh' | 'sz' | 'bj'; file: string; name?: string; kind: 'stock' | 'etf' }> = []
    for (const market of ['sh', 'sz', 'bj'] as const) {
      const dir = join(root, 'vipdoc', market, 'lday')
      let entries: string[]
      try {
        entries = await readdir(dir)
      } catch {
        continue
      }
      for (const entry of entries) {
        if (!entry.toLowerCase().endsWith('.day')) continue
        const key = entry.slice(0, -4).toLowerCase()
        const isStock = isAShareStock(key)
        const isEtf = !isStock && isAShareEtf(key)
        if (!isStock && !isEtf) continue
        const code = key.slice(2)
        if (!/^\d{6}$/.test(code)) continue
        const name = names.get(key)
        if (isStock && name !== undefined && isStStockName(name)) continue
        files.push({ key, code, market, file: join(dir, entry), ...(name ? { name } : {}), kind: isStock ? 'stock' : 'etf' })
      }
    }
    if (files.length === 0) return null

    const prepared: PreparedStock[] = []
    const bySymbol = new Map<string, PreparedStock>()
    let maxDate = 0
    let cursor = 0
    const tailBytes = (TAIL_BARS + 20) * RECORD_SIZE
    const workerCount = Math.min(64, files.length)

    const worker = async (): Promise<void> => {
      const readBuf = Buffer.alloc(tailBytes)
      while (cursor < files.length) {
        const item = files[cursor]!
        cursor += 1
        let fh: Awaited<ReturnType<typeof open>> | undefined
        try {
          fh = await open(item.file, 'r')
          const st = await fh.stat()
          if (st.size < MIN_BARS * RECORD_SIZE || st.size % RECORD_SIZE !== 0) continue
          const readLen = Math.min(st.size, tailBytes)
          const startPos = st.size - readLen
          const { bytesRead } = await fh.read(readBuf, 0, readLen, startPos)
          if (bytesRead < MIN_BARS * RECORD_SIZE) continue
          const slice = readBuf.subarray(0, bytesRead - (bytesRead % RECORD_SIZE))
          const rawBars = decodeDayFile(slice, item.kind)
          if (rawBars.length < MIN_BARS) continue

          const divs = gbbq.dividends.get(item.key) ?? []
          const merged = mergeOverlayBars(rawBars, overlay.byKey.get(item.key), divs)
          const trimmed = merged.length > TAIL_BARS ? merged.slice(-TAIL_BARS) : merged
          const adjusted = forwardAdjust(trimmed, divs, item.kind === 'etf' ? 3 : 2)
          const lastBar = adjusted[adjusted.length - 1]!
          if (item.kind === 'stock' && lastBar.date > maxDate) maxDate = lastBar.date

          const symbol = `${item.code}.${item.market.toUpperCase()}`
          const floatEvs = item.kind === 'stock' ? gbbq.floats.get(item.key) : undefined
          const stock: PreparedStock = {
            key: item.key,
            symbol,
            code: item.code,
            ...(item.name ? { name: item.name } : {}),
            lastDate: lastBar.date,
            lastAmount: lastBar.amount ?? 0,
            lastClose: lastBar.close,
            klines: toKlines(adjusted),
            ztInput: buildZtInput(item.code, adjusted, floatEvs),
          }
          bySymbol.set(symbol, stock)
          if (item.kind === 'stock') prepared.push(stock)
        } catch {
          /* 单只文件异常静默跳过 */
        } finally {
          await fh?.close().catch(() => {})
        }
      }
    }

    await Promise.all(Array.from({ length: workerCount }, () => worker()))
    prepared.sort((a, b) => (b.lastAmount - a.lastAmount) || a.symbol.localeCompare(b.symbol))

    const snap: MarketSnapshot = { version, maxDate, stocks: prepared, bySymbol }
    snapshotCache = { data: snap, loadedAt: Date.now() }
    return snap
  })()

  try {
    const snap = await snapshotLoading
    return snap === null ? null : { snapshot: snap, cached: false }
  } finally {
    snapshotLoading = undefined
  }
}

/** 复用单 vm 上下文批量执行自定义 JS 选股器，按批过边界避免每只股票重复建立超时看门狗。 */
function compileCustomBatchEvaluator(source: string): (
  items: readonly PreparedStock[],
  params: Record<string, number>,
) => Array<{ stock: PreparedStock; out: unknown; error?: boolean }> {
  const sandbox: Record<string, unknown> = {
    Math,
    Number,
    Array,
    Object,
    String,
    Boolean,
    Date,
    isFinite,
    isNaN,
    parseFloat,
    parseInt,
    Infinity,
    NaN,
    __batch: null,
    __params: null,
  }
  const ctx = vm.createContext(sandbox)
  new vm.Script(`const __evalFn = (${source});`).runInContext(ctx, { timeout: 200 })
  const batchScript = new vm.Script(`
    __batch.map(bars => {
      try { return { ok: true, out: __evalFn(bars, __params) }; }
      catch { return { ok: false, out: null }; }
    })
  `)
  return (items, params) => {
    const results: Array<{ stock: PreparedStock; out: unknown; error?: boolean }> = []
    const CHUNK = 128
    sandbox.__params = params
    try {
      for (let i = 0; i < items.length; i += CHUNK) {
        const chunk = items.slice(i, i + CHUNK)
        sandbox.__batch = chunk.map(s => s.klines)
        try {
          const batchOut = batchScript.runInContext(ctx, { timeout: 3000 }) as Array<{ ok: boolean; out: unknown }>
          for (let j = 0; j < chunk.length; j++) {
            const item = batchOut[j]
            results.push({ stock: chunk[j]!, out: item?.out ?? null, error: item?.ok === false })
          }
        } catch {
          for (const st of chunk) results.push({ stock: st, out: null, error: true })
        }
      }
    } finally {
      sandbox.__batch = null
      sandbox.__params = null
    }
    return results
  }
}

function normalizeSymbolKey(raw: string): string {
  const s = raw.trim().toUpperCase()
  if (/^\d{6}\.(SH|SZ|BJ)$/.test(s)) return s
  if (/^\d{6}$/.test(s)) {
    if (s.startsWith('6') || s.startsWith('5')) return `${s}.SH`
    if (s.startsWith('0') || s.startsWith('3') || s.startsWith('1')) return `${s}.SZ`
    return `${s}.BJ`
  }
  return s
}

/** 后端全市场高速批量选股。本地通达信未配置或非 A 股市场时返回 null（前端自动回退逐只扫描）。 */
export async function runLocalBatchScreenerScan(
  req: ScreenerScanRequest,
  customRecords: readonly CustomScreenerRecord[],
): Promise<ScreenerScanResult | null> {
  const t0 = performance.now()
  const market = (req.market ?? 'cn').toLowerCase()
  if (market !== 'cn') return null

  const loaded = await loadMarketSnapshot()
  if (loaded === null) return null
  const { snapshot, cached } = loaded

  const scope: ScreenerScanScope = req.scope === 'all' || req.scope === 'pool' ? req.scope : 'main'
  const params = req.params ?? {}
  const maxDate = snapshot.maxDate

  let targets: PreparedStock[]
  let universeSize: number

  if (scope === 'pool') {
    const list = req.symbols ?? []
    targets = []
    for (const item of list) {
      const norm = normalizeSymbolKey(item.symbol)
      const st = snapshot.bySymbol.get(norm)
      if (st !== undefined) targets.push(st)
    }
    universeSize = list.length
  } else {
    const filtered = scope === 'main'
      ? snapshot.stocks.filter(s => CN_MAIN_BOARD_RE.test(s.symbol))
      : snapshot.stocks
    // 剔除停牌股（本地最新日早于市场最新交易日），与通达信和日报保持一致
    const active = maxDate > 0 ? filtered.filter(s => s.lastDate === maxDate) : filtered
    universeSize = active.length
    const limit = typeof req.scanLimit === 'number' && Number.isFinite(req.scanLimit) && req.scanLimit > 0
      ? Math.min(6000, Math.trunc(req.scanLimit))
      : active.length
    targets = active.slice(0, limit)
  }

  const isNativeZt = NATIVE_ZT_SCREENER_IDS.has(req.screenerId)
  const customRec = !isNativeZt ? customRecords.find(r => r.id === req.screenerId) : undefined
  const builtinDef = !isNativeZt && !customRec ? screenerParadigms.find(d => d.id === req.screenerId) : undefined

  if (!isNativeZt && !customRec && !builtinDef) {
    return null
  }

  const hits: ScreenerScanHit[] = []
  let scanned = 0
  let failed = 0

  if (customRec) {
    const batchEval = compileCustomBatchEvaluator(customRec.evaluateSource)
    const batchRes = batchEval(targets, params)
    scanned = targets.length
    for (const { stock: st, out, error } of batchRes) {
      if (error) {
        failed += 1
        continue
      }
      const m = out as { metrics?: Record<string, number>; reason?: string } | null
      if (m && typeof m === 'object' && m.metrics && typeof m.reason === 'string') {
        hits.push({
          market: 'cn',
          symbol: st.symbol,
          ...(st.name ? { name: st.name } : {}),
          date: formatDateDash(st.lastDate),
          price: st.lastClose,
          metrics: m.metrics,
          reason: m.reason,
        })
      }
    }
  } else {
    for (const st of targets) {
      scanned += 1
      try {
        let match: { metrics: Record<string, number>; reason: string; reasonKey?: string; reasonParams?: Record<string, string | number> } | null = null
        if (isNativeZt) {
          match = evaluateNativeZtScreener(req.screenerId, st.ztInput, params)
        } else if (builtinDef !== undefined) {
          const out = builtinDef.evaluate(st.klines, params)
          if (out) {
            match = {
              metrics: { ...out.metrics },
              reason: out.reason,
              ...(out.reasonKey !== undefined ? { reasonKey: out.reasonKey } : {}),
              ...(out.reasonParams !== undefined ? { reasonParams: { ...out.reasonParams } } : {}),
            }
          }
        }

        if (match !== null) {
          hits.push({
            market: 'cn',
            symbol: st.symbol,
            ...(st.name ? { name: st.name } : {}),
            date: formatDateDash(st.lastDate),
            price: st.lastClose,
            metrics: match.metrics,
            reason: match.reason,
            ...(match.reasonKey !== undefined ? { reasonKey: match.reasonKey } : {}),
            ...(match.reasonParams !== undefined ? { reasonParams: match.reasonParams } : {}),
          })
        }
      } catch {
        failed += 1
      }
    }
  }

  return {
    ok: true,
    screenerId: req.screenerId,
    dataDate: maxDate > 0 ? formatDateDash(maxDate) : '',
    universeSize,
    scanned,
    failed,
    elapsedMs: Math.round(performance.now() - t0),
    cached,
    hits,
  }
}

export function clearScreenerSnapshotCache(): void {
  snapshotCache = undefined
}
