/**
 * A 股日线优先读本机通达信（只读），只有缺的那几天才向行情接口要。
 *
 * 为什么：页面每 30 秒重取一次 750 根日线，自选股也各取一份，全走腾讯 K 线接口，域名被 WAF
 * 拦一次图就全断。本地历史不依赖网络，接口只需要补尾巴，请求量和影响面都小得多。
 *
 * 通达信目录由 DSH_TRADING_TDX_DIR 或 DSH home 的 local-data.json（tdxDir）配置；
 * 未配置、没有目录或文件时返回 null，调用方照旧走接口。
 * 接管 A 股个股和场内 ETF（ETF 价格精度和成交量单位另有处理，见 decodeDayFile）；
 * 指数的成交量口径不同，LOF 等其它基金没核对过，都留给接口。
 */
import { open, readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { Kline } from '@dshtrading/api'
import { dailyBarsDir, tdxDir } from './local-data-config.ts'
import { gbbqSymbol, isAShareStock, readLocalDividends, readLocalSplits, type DividendEvent, type SplitEvent } from './local-gbbq.ts'
export { isAShareStock } from './local-gbbq.ts'

const RECORD_SIZE = 32
const DAY_MS = 86_400_000
const SHANGHAI_OFFSET_MS = 8 * 3_600_000
/** 集合竞价开始，此后当天才算应该有 K 线。 */
const SESSION_START_MINUTES = 9 * 60 + 15
/** 缺口超过这么多个工作日说明通达信很久没更新，不拼接，整段交给接口。 */
const MAX_TAIL_WEEKDAYS = 30
/** 尾巴和本地重叠那根的收盘价差超过这个比例，说明缺口里有除权，本地历史的复权基准已过期。 */
/**
 * 本地最后一根与接口那根的收盘价允许的差（只容四舍五入）。原来 0.5%，缺口里的小额分红能混过去，
 * 拼出一根假涨跌（2026-11-04 审核）；缺口里的除权另外按 gbbq 直接拒绝拼接（hasExRightsAfter）。
 */
const OVERLAP_TOLERANCE = 0.0005
const TAIL_CACHE_MS = 60_000

/** 通达信 .day 的一根原始 K 线：价格是元，成交量是手。 */
export interface RawDayBar {
  date: number
  open: number
  high: number
  low: number
  close: number
  volume: number
  amount?: number
}

/** 场内 ETF：沪市 51/56/58 开头，深市 159 开头。 */
const ETF_PREFIXES: Record<string, readonly string[]> = {
  sh: ['51', '56', '58'],
  sz: ['159'],
}

function hasPrefix(table: Record<string, readonly string[]>, key: string): boolean {
  const prefixes = table[key.slice(0, 2)] ?? []
  return prefixes.some(prefix => key.slice(2).startsWith(prefix))
}

/** sh510300 这样的代码是否场内 ETF。 */
export function isAShareEtf(key: string): boolean {
  return hasPrefix(ETF_PREFIXES, key)
}

/**
 * 解析 .day 文件：32 字节一条。个股价格放大 100 倍、成交量单位是股；ETF 价格放大 1000 倍，
 * 成交量平时是份，放量日超出 32 位上限时通达信改存手（2026-11-03 实测 588200、510300 都有）。
 * ETF 每根按「成交额 / 成交量」落在当天高低价之间来认单位，两种都对不上的记录跳过。
 */
export function decodeDayFile(raw: Buffer, kind: 'stock' | 'etf' = 'stock'): RawDayBar[] {
  if (raw.length % RECORD_SIZE !== 0) throw new Error('Unsupported .day file layout')
  const scale = kind === 'etf' ? 1000 : 100
  const bars: RawDayBar[] = []
  for (let offset = 0; offset < raw.length; offset += RECORD_SIZE) {
    const date = raw.readUInt32LE(offset)
    const open = raw.readUInt32LE(offset + 4)
    const high = raw.readUInt32LE(offset + 8)
    const low = raw.readUInt32LE(offset + 12)
    const close = raw.readUInt32LE(offset + 16)
    const valid = date >= 19900101 && date <= 21001231 && close > 0 && high >= low && high >= open && high >= close && low <= open && low <= close
    if (!valid) continue
    const rawVolume = raw.readUInt32LE(offset + 24)
    const amount = raw.readFloatLE(offset + 20)
    let volume = rawVolume / 100
    if (kind === 'etf' && rawVolume > 0) {
      const within = (price: number): boolean => price >= low / scale * 0.98 && price <= high / scale * 1.02
      if (within(amount / rawVolume)) volume = rawVolume / 100
      else if (within(amount / rawVolume / 100)) volume = rawVolume
      else continue
    }
    bars.push({ date, open: open / scale, high: high / scale, low: low / scale, close: close / scale, volume,
      ...(Number.isFinite(amount) && amount > 0 ? { amount } : {}) })
  }
  return bars
}

/** ETF 单日涨跌幅上限是 20%（科创/创业板 ETF），超过这个幅度只能是份额拆分或合并。 */
const ETF_SPLIT_JUMP = 0.25

/**
 * 份额拆分按 gbbq 类别 11 复权之后，仍然超过这个幅度的跳变说明拆分没有记录；比例不能从价格倒推，
 * 所以只保留这次跳变之后的历史（兜底；2026-11-07 起 588200、588170 的拆分已由 gbbq 复权，见 splitEvents）。
 */
export function sinceLastSplit(bars: readonly RawDayBar[]): RawDayBar[] {
  for (let i = bars.length - 1; i > 0; i--) {
    if (Math.abs(bars[i]!.close / bars[i - 1]!.close - 1) > ETF_SPLIT_JUMP) return bars.slice(i)
  }
  return [...bars]
}

/**
 * ETF 份额拆分换成前复权事件：1 份拆成 r 份，等于每 10 份送 (r - 1) × 10 份（合并时 r < 1，送转为负）。
 * 比例来自 gbbq 原文，不从价格推；比例不是正数的记录跳过。
 */
export function splitEvents(splits: readonly SplitEvent[]): DividendEvent[] {
  return splits
    .filter(split => Number.isFinite(split.ratio) && split.ratio > 0 && split.ratio !== 1)
    .map(split => ({ date: split.date, cash: 0, rightsPrice: 0, bonus: (split.ratio - 1) * 10, rights: 0 }))
}

/**
 * 通达信口径前复权：除权日之前的价格换成 (P - c) / m，c = (派现 - 配股数 × 配股价) / 10，
 * m = 1 + (送转数 + 配股数) / 10，多个事件从新到旧复合。除权日在最新 K 线之后的事件尚未生效；
 * 除权日停牌时落到其后第一根。这是通达信的口径；腾讯的前复权在有分红的股票上有微小差异
 * （2026-11-03 实测 300750 最大 0.10 元，约 0.04%），所以两边不混用同一段历史。
 */
export function forwardAdjust(bars: readonly RawDayBar[], events: readonly DividendEvent[], decimals = 2): RawDayBar[] {
  const a = bars.map(() => 1)
  const b = bars.map(() => 0)
  const last = bars[bars.length - 1]
  if (last !== undefined) {
    for (const event of [...events].sort((x, y) => y.date - x.date)) {
      if (event.date > last.date) continue
      const index = bars.findIndex(bar => bar.date >= event.date)
      if (index <= 0) continue
      const m = 1 + (event.bonus + event.rights) / 10
      const c = (event.cash - event.rights * event.rightsPrice) / 10
      if (m <= 0) continue
      for (let i = 0; i < index; i++) {
        b[i] = b[i]! - a[i]! * c / m
        a[i] = a[i]! / m
      }
    }
  }
  const unit = 10 ** decimals
  const round = (value: number): number => Math.floor(value * unit + 0.5 + 1e-9) / unit
  return bars.map((bar, i) => ({
    ...bar,
    open: round(a[i]! * bar.open + b[i]!),
    high: round(a[i]! * bar.high + b[i]!),
    low: round(a[i]! * bar.low + b[i]!),
    close: round(a[i]! * bar.close + b[i]!),
  }))
}

function dateToOpenTime(date: number): number {
  return Date.UTC(Math.floor(date / 10000), Math.floor(date / 100) % 100 - 1, date % 100)
}

export function toKlines(bars: readonly RawDayBar[]): Kline[] {
  return bars.map((bar) => {
    const openTime = dateToOpenTime(bar.date)
    return { openTime, open: bar.open, high: bar.high, low: bar.low, close: bar.close, volume: bar.volume,
      ...(bar.amount !== undefined ? { amount: bar.amount } : {}), closeTime: openTime + DAY_MS - 1 }
  })
}

/** 本地最后一根之后，到现在为止应该已经有 K 线的工作日数（不知道节假日，只排除周末）。 */
export function missingWeekdays(lastDate: number, now: number): number {
  const shanghai = new Date(now + SHANGHAI_OFFSET_MS)
  const minutes = shanghai.getUTCHours() * 60 + shanghai.getUTCMinutes()
  const today = Date.UTC(shanghai.getUTCFullYear(), shanghai.getUTCMonth(), shanghai.getUTCDate())
  let missing = 0
  for (let day = dateToOpenTime(lastDate) + DAY_MS; day <= today; day += DAY_MS) {
    const weekday = new Date(day).getUTCDay()
    if (weekday === 0 || weekday === 6) continue
    if (day === today && minutes < SESSION_START_MINUTES) continue
    missing += 1
  }
  return missing
}

/**
 * 本地历史接上接口的尾巴。尾巴必须包含本地最后一根，且收盘价对得上；对不上说明缺口里有除权，
 * 返回 null，由调用方改用接口的整段数据。尾巴里比本地新的 K 线直接追加。
 */
export function joinTail(local: readonly Kline[], tail: readonly Kline[]): Kline[] | null {
  const last = local[local.length - 1]
  if (last === undefined) return null
  const overlap = tail.find(bar => bar.openTime === last.openTime)
  if (overlap === undefined || Math.abs(overlap.close / last.close - 1) > OVERLAP_TOLERANCE) return null
  return [...local, ...tail.filter(bar => bar.openTime > last.openTime)]
}

export type TailFetcher = (symbol: string, limit: number) => Promise<Kline[]>

/** 本地最后一根之后有没有除权除息事件：有就说明本地前复权基准和接口不同，不能拼。 */
export function hasExRightsAfter(events: readonly { date: number }[] | null, lastDate: number): boolean {
  return (events ?? []).some(event => event.date > lastDate)
}

const tailCache = new Map<string, { at: number; lastDate: number; rows: Kline[] }>()
/**
 * 补尾巴失败的时刻。失败也缓存同样久：页面每 30 秒重取一次，接口被拦时每次都要把两个 K 线域名
 * 各等一遍超时，单次请求拖到 5 秒以上，还占着服务（2026-11-03 实测）。
 */
const tailFailedAt = new Map<string, number>()

async function cachedTail(symbol: string, lastDate: number, limit: number, fetchTail: TailFetcher, now: number): Promise<Kline[]> {
  const hit = tailCache.get(symbol)
  if (hit !== undefined && hit.lastDate === lastDate && now - hit.at < TAIL_CACHE_MS) return hit.rows
  const failedAt = tailFailedAt.get(symbol)
  if (failedAt !== undefined && now - failedAt < TAIL_CACHE_MS) throw new Error('tail fetch failed recently')
  try {
    const rows = await fetchTail(symbol, limit)
    tailFailedAt.delete(symbol)
    tailCache.set(symbol, { at: now, lastDate, rows })
    return rows
  } catch (error) {
    tailFailedAt.set(symbol, now)
    throw error
  }
}

/** 复权要用的事件：个股是除权除息；ETF 再加 gbbq 里的份额拆分。读不到 gbbq 返回 null。 */
async function adjustEvents(key: string, kind: 'stock' | 'etf'): Promise<DividendEvent[] | null> {
  const dividends = await readLocalDividends(key)
  if (dividends === null || kind === 'stock') return dividends
  const splits = await readLocalSplits(key)
  return splits === null ? null : [...dividends, ...splitEvents(splits)]
}

export interface DailyBarsOverlay {
  version: string
  latestDate: number
  /** key (sh600519) -> 按日期升序的增量日线 */
  byKey: Map<string, RawDayBar[]>
}

let overlayCache: { dir: string; checkedAt: number; data: DailyBarsOverlay } | undefined
const OVERLAY_CHECK_MS = 10_000

/** 读取固定目录（daily-bars/YYYYMMDD.json）中的每日增量日线（10 秒版本缓存）。 */
export async function loadDailyBarsOverlay(): Promise<DailyBarsOverlay> {
  const dir = dailyBarsDir()
  const now = Date.now()
  if (overlayCache && overlayCache.dir === dir && now - overlayCache.checkedAt < OVERLAY_CHECK_MS) {
    return overlayCache.data
  }
  const empty: DailyBarsOverlay = { version: '', latestDate: 0, byKey: new Map() }
  let entries: string[]
  try {
    entries = (await readdir(dir)).filter(n => /^\d{8}\.json$/.test(n)).sort()
  } catch {
    overlayCache = { dir, checkedAt: now, data: empty }
    return empty
  }
  if (entries.length === 0) {
    overlayCache = { dir, checkedAt: now, data: empty }
    return empty
  }
  // 只取最近 35 个增量日（足以覆盖通达信长期未更新的缺口）
  const recent = entries.slice(-35)
  const sigParts: string[] = []
  for (const name of recent) {
    try {
      const st = await stat(join(dir, name))
      sigParts.push(`${name}:${st.size}:${Math.trunc(st.mtimeMs)}`)
    } catch {
      /* ignore */
    }
  }
  const version = sigParts.join('|')
  if (overlayCache && overlayCache.dir === dir && overlayCache.data.version === version) {
    overlayCache.checkedAt = now
    return overlayCache.data
  }

  const byKey = new Map<string, RawDayBar[]>()
  let latestDate = 0
  for (const name of recent) {
    const fileDate = Number(name.slice(0, 8))
    if (!Number.isFinite(fileDate) || fileDate < 19900101) continue
    try {
      const parsed = JSON.parse(await readFile(join(dir, name), 'utf8')) as {
        date?: string
        bars?: Record<string, number[]>
      }
      const d = parsed.date && /^\d{8}$/.test(parsed.date) ? Number(parsed.date) : fileDate
      const barsMap = parsed.bars
      if (!barsMap || typeof barsMap !== 'object') continue
      if (d > latestDate) latestDate = d
      for (const [key, tuple] of Object.entries(barsMap)) {
        if (!Array.isArray(tuple) || tuple.length < 5) continue
        const [o, h, l, c, vol, amt] = tuple
        if (!(c! > 0 && o! > 0 && h! >= l! && l! > 0)) continue
        const bar: RawDayBar = {
          date: d,
          open: o!,
          high: h!,
          low: l!,
          close: c!,
          volume: vol!,
          ...(typeof amt === 'number' && Number.isFinite(amt) && amt > 0 ? { amount: amt } : {}),
        }
        const list = byKey.get(key)
        if (list === undefined) byKey.set(key, [bar])
        else list.push(bar)
      }
    } catch {
      /* 单日文件损坏不影响其余日期 */
    }
  }
  const data: DailyBarsOverlay = { version, latestDate, byKey }
  overlayCache = { dir, checkedAt: now, data }
  return data
}

/** 将本地固定目录中的增量日线合并到通达信 .day 末尾（仅追加严格更新且无缺口除权的交易日）。 */
export function mergeOverlayBars(
  base: readonly RawDayBar[],
  extra: readonly RawDayBar[] | undefined,
  events: readonly DividendEvent[],
): RawDayBar[] {
  if (!extra || extra.length === 0 || base.length === 0) return [...base]
  const lastDate = base[base.length - 1]!.date
  const newer = extra.filter(b => b.date > lastDate)
  if (newer.length === 0) return [...base]
  // 若本地最后一根之后有除权除息，不直接拼接未复权增量，避免产生假跳空
  if (hasExRightsAfter(events, lastDate)) return [...base]
  return [...base, ...newer]
}

/** 只读 .day 和 gbbq（自动叠合 daily-bars 增量），不接受请求参数中的路径。任何一步读不到都返回 null，调用方走接口。 */
export async function readLocalBars(symbol: string): Promise<Kline[] | null> {
  const key = gbbqSymbol(symbol)
  if (key === null) return null
  const kind = isAShareStock(key) ? 'stock' : isAShareEtf(key) ? 'etf' : null
  if (kind === null) return null
  const root = tdxDir()
  if (root === undefined) return null
  try {
    const rawBars = decodeDayFile(await readFile(join(root, 'vipdoc', key.slice(0, 2), 'lday', `${key}.day`)), kind)
    const events = await adjustEvents(key, kind)
    if (rawBars.length === 0 || events === null) return null
    const overlay = await loadDailyBarsOverlay()
    const bars = mergeOverlayBars(rawBars, overlay.byKey.get(key), events)
    if (kind === 'stock') return toKlines(forwardAdjust(bars, events, 2))
    // ETF：分红和份额拆分一起复权；复权后还有的大跳变（拆分没记录）才截断
    return toKlines(sinceLastSplit(forwardAdjust(bars, events, 3)))
  } catch {
    return null
  }
}

/** 图表角落的数据新鲜度（GET /data-status）。日期都是 YYYY-MM-DD；没有本地数据 = null。 */
export interface DataStatusWire {
  /** 本地通达信日线最后一根的日期；之后的 K 线由行情接口补。 */
  localThrough: string | null
  /** 指南针活跃市值最后一天。 */
  amvThrough: string | null
}

/** 本地通达信日线最后一根的日期（YYYY-MM-DD）；读不到本地数据 = null。 */
export async function localDailyThrough(symbol: string): Promise<string | null> {
  const local = await readLocalBars(symbol)
  if (local === null || local.length === 0) return null
  return new Date(local[local.length - 1]!.openTime).toISOString().slice(0, 10)
}

function barDate(bar: Kline): number {
  const day = new Date(bar.openTime)
  return day.getUTCFullYear() * 10000 + (day.getUTCMonth() + 1) * 100 + day.getUTCDate()
}

/**
 * 本地日线，必要时接上接口的尾巴。返回 null 表示本地接管不了（没有文件、缺口太长、缺口里有
 * 除权），调用方走接口。接口失败时返回本地已有部分，页面照常显示，当天那根由实时报价补。
 */
export async function localDailyKlines(symbol: string, limit: number | undefined, fetchTail: TailFetcher, now: number = Date.now()): Promise<Kline[] | null> {
  const local = await readLocalBars(symbol)
  if (local === null) return null
  const last = local[local.length - 1]!
  const count = limit ?? 100
  const lastDate = barDate(last)
  const missing = missingWeekdays(lastDate, now)
  if (missing === 0) return local.slice(-count)
  if (missing > MAX_TAIL_WEEKDAYS) return null
  // 缺口里已知有除权：本地和接口的复权基准不一致，拼起来或只给本地再追加实时价都会出假跳空，交给接口整段
  const key = gbbqSymbol(symbol)
  if (key !== null && hasExRightsAfter(await adjustEvents(key, isAShareEtf(key) ? 'etf' : 'stock'), lastDate)) return null
  let tail: Kline[]
  try {
    tail = await cachedTail(symbol, lastDate, missing + 2, fetchTail, now)
  } catch {
    return local.slice(-count)
  }
  const joined = joinTail(local, tail)
  return joined === null ? null : joined.slice(-count)
}

const TNF_HEADER = 50
const TNF_RECORD = 360
const TNF_NAME_OFFSET = 31
const TNF_FILES: ReadonlyArray<readonly [market: 'sh' | 'sz' | 'bj', file: string]> = [
  ['sh', 'shs.tnf'],
  ['sz', 'szs.tnf'],
  ['bj', 'bjs.tnf'],
]
const MIN_SCREENER_BARS = 60
const ACTIVE_WINDOW_MS = 20 * DAY_MS

function isStStockName(name: string): boolean {
  return name.includes('ST') || name.endsWith('退') || name.startsWith('退市')
}

async function readLocalTnfNames(root: string): Promise<Map<string, string>> {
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

/**
 * 从本机通达信（vipdoc + T0002/hq_cache/*.tnf）读取活跃非 ST 的 A 股全集名册，
 * 按最近一日成交额降序排列（供选股器扫描池按流动性优先扫描）。未配置通达信时返回 []。
 */
export async function readLocalCnSymbols(): Promise<Array<{ symbol: string; name?: string }>> {
  const root = tdxDir()
  if (root === undefined) return []
  const names = await readLocalTnfNames(root)
  const candidates: Array<{ key: string; market: 'sh' | 'sz' | 'bj'; code: string; file: string; name?: string }> = []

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
      if (!isAShareStock(key)) continue
      const code = key.slice(2)
      if (!/^\d{6}$/.test(code)) continue
      const name = names.get(key)
      if (name !== undefined && isStStockName(name)) continue
      candidates.push({ key, market, code, file: join(dir, entry), ...(name ? { name } : {}) })
    }
  }
  if (candidates.length === 0) return []

  const inspected: Array<{ symbol: string; name?: string; lastDate: number; amount: number }> = []
  let maxDate = 0
  let cursor = 0
  const workerCount = Math.min(48, candidates.length)

  const inspectWorker = async (): Promise<void> => {
    const buf = Buffer.alloc(RECORD_SIZE)
    while (cursor < candidates.length) {
      const item = candidates[cursor]!
      cursor += 1
      let fh: Awaited<ReturnType<typeof open>> | undefined
      try {
        fh = await open(item.file, 'r')
        const st = await fh.stat()
        if (st.size < MIN_SCREENER_BARS * RECORD_SIZE || st.size % RECORD_SIZE !== 0) continue
        const { bytesRead } = await fh.read(buf, 0, RECORD_SIZE, st.size - RECORD_SIZE)
        if (bytesRead < RECORD_SIZE) continue
        const lastDate = buf.readUInt32LE(0)
        const close = buf.readUInt32LE(16)
        const amount = buf.readFloatLE(20)
        if (lastDate < 19900101 || lastDate > 21001231 || close <= 0) continue
        if (lastDate > maxDate) maxDate = lastDate
        inspected.push({
          symbol: `${item.code}.${item.market.toUpperCase()}`,
          ...(item.name ? { name: item.name } : {}),
          lastDate,
          amount: Number.isFinite(amount) && amount > 0 ? amount : 0,
        })
      } catch {
        /* 单文件损坏或无法读取时跳过 */
      } finally {
        await fh?.close().catch(() => {})
      }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => inspectWorker()))
  if (inspected.length === 0) return []

  const maxTime = dateToOpenTime(maxDate)
  return inspected
    .filter(item => maxTime - dateToOpenTime(item.lastDate) <= ACTIVE_WINDOW_MS)
    .sort((a, b) => (b.amount - a.amount) || a.symbol.localeCompare(b.symbol))
    .map(({ symbol, name }) => ({ symbol, ...(name ? { name } : {}) }))
}
