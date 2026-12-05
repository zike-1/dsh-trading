/** 将快照并入所属的行情周期。日 K 在相邻交易日且具备真实开高低时可补一根。 */
import { getMarketSessionStatus } from './market-status.ts'
import { MARKET_TIMEZONE, adjacentWeekday, marketLocalDay } from './market-time.ts'
import { tickerBarMergeable } from './five-day-series.ts'
import type { MarketLocaleKey } from './contract.ts'
import type { Kline, MarketId, Ticker } from './types.ts'

/** 日线级别：只有它才允许补「当日未完成」日 K（见模块头：周/月线不补）。 */
const DAILY_INTERVALS: ReadonlySet<string> = new Set(['1d'])

/**
 * 常规时段的可交易状态白名单。集合竞价与午间休市同属交易日（当日那根在图上该在），
 * 故一并列入；美股盘前/盘后是 market-status.ts 的两个独立态（status.preMarket /
 * status.afterHours），延长时段的价与极值不属于常规日 K——写进日 K 的最高/最低会让按
 * (H+L+C)/3 取典型价的指标（KDAS 的 Anchored VWAP）吃到延长时段，故排除。
 * 周末休市与开市前/收市后（cn/hk 均为 status.closed）同样不在白名单内。
 */
const TRADABLE_STATUS: ReadonlySet<MarketLocaleKey> = new Set(['status.trading', 'status.auction', 'status.midday'])

/** 一根日 K 的名义时长。 */
const DAY_MS = 86_400_000

/**
 * 快照量换成 K 线的成交量单位。A 股报价的量是股（腾讯报价把手 ×100），日 K 的量是手
 * （腾讯 K 线和本地通达信都是手），不换的话当日那根放大 100 倍、把整列成交量压扁（2026-11-03）。
 * 港股、美股两边都是股，原样。
 */
function barVolume(market: MarketId, ticker: SessionTicker, source: string | undefined): number | undefined {
  const { volume } = ticker
  if (volume === undefined || !Number.isFinite(volume) || volume <= 0) return undefined
  if (market === 'us') return volume
  if (market === 'cn' && source === 'eastmoney') return volume
  if (source !== 'tencent' && !(source === undefined && hasSessionRange(ticker))) return undefined
  return market === 'cn' ? volume / 100 : market === 'hk' ? volume : undefined
}

export interface TickerBarContext {
  /** 标的所属市场（决定时区/交易时段口径）。 */
  readonly market: MarketId
  /** 图上这条 bar 序列的级别（调用处传入；null = 还没落地）。 */
  readonly interval: string | null
  readonly source?: string | undefined
}

/** 最近一次 ticker 快照与它本次的取数源（全量重取落地时的复原依据）。 */
export interface TickerSnapshot {
  readonly ticker: SessionTicker
  /** 该快照的取数源；undefined = 未标注（与 bar 源未知同义，按「还不确定」处理）。 */
  readonly source: string | undefined
}

/** Optional session fields returned by stock quote feeds such as Tencent. */
type SessionTicker = Ticker & Partial<Pick<Kline, 'open' | 'high' | 'low'>>

function hasSessionRange(ticker: SessionTicker): ticker is Ticker & Pick<Kline, 'open' | 'high' | 'low'> {
  const { open, high, low, price } = ticker
  return open !== undefined && high !== undefined && low !== undefined &&
    Number.isFinite(open) && Number.isFinite(high) && Number.isFinite(low) &&
    low > 0 && low <= Math.min(open, price) && high >= Math.max(open, price)
}

/** 该快照时刻是否落在常规时段的可交易时点（见 TRADABLE_STATUS）。 */
function tradableAt(market: MarketId, at: number): boolean {
  return TRADABLE_STATUS.has(getMarketSessionStatus(market, at).statusKey)
}

/**
 * 市场本地日历日 → 该日的行情日界（UTC 零点 epoch ms）。
 *
 * 不用「本地零点」是因为 KDAS 等日级指标按 `new Date(openTime).getUTC*` 读交易日，
 * 而本仓日 K 的 openTime 口径（tencent 的 "UTC 当日零点锚定，行情日界语义"、yahoo 的
 * 当日开盘时刻）共享同一条不变量：**openTime 的 UTC 日期 == 市场本地日**。本地零点
 * 会让 cn/hk 落到前一 UTC 日期，把指标眼里的交易日整体挪一天。
 */
function dayAnchorMs(localDay: string): number {
  const parts = localDay.split('-')
  return Date.UTC(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]))
}

/** 同日语义：快照价并进最后一根；无变化（含价格已在区间内）返回原数组。 */
function mergeIntoLast(prev: Kline[], price: number, high = price, low = price, volume?: number): Kline[] {
  const last = prev[prev.length - 1]
  if (last === undefined) return prev
  if (volume !== undefined && volume < last.volume) return prev
  if (last.close === price && last.high >= high && last.low <= low && (volume === undefined || volume === last.volume)) return prev
  const merged: Kline = {
    ...last,
    close: price,
    high: Math.max(last.high, high),
    low: Math.min(last.low, low),
    volume: volume ?? last.volume,
  }
  return [...prev.slice(0, -1), merged]
}

/** 跨过无法确认是否交易的工作日时，等待行情源返回缺失的 K 线。 */
export function withTickerBar(prev: Kline[], ticker: SessionTicker, context: TickerBarContext): Kline[] {
  const last = prev[prev.length - 1]
  const price = ticker.price
  if (last === undefined || !Number.isFinite(price) || price <= 0) return prev
  if (!Number.isFinite(ticker.timestamp)) return prev
  const timezone = MARKET_TIMEZONE[context.market]
  if (context.interval === null) return prev
  if (timezone === null || !DAILY_INTERVALS.has(context.interval)) {
    return ticker.timestamp >= last.openTime && ticker.timestamp <= last.closeTime ? mergeIntoLast(prev, price) : prev
  }
  if (!Number.isFinite(last.openTime)) return prev
  const lastDay = new Date(last.openTime).toISOString().slice(0, 10)
  const snapshotDay = marketLocalDay(timezone, ticker.timestamp)
  if (lastDay === snapshotDay) {
    if (context.market === 'us' && !tradableAt('us', ticker.timestamp)) return prev
    if (context.market !== 'cn' && context.market !== 'hk' && context.market !== 'us') return mergeIntoLast(prev, price)
    const volume = barVolume(context.market, ticker, context.source)
    return hasSessionRange(ticker)
      ? mergeIntoLast(prev, price, ticker.high, ticker.low, volume)
      : mergeIntoLast(prev, price, price, price, volume)
  }
  if (!adjacentWeekday(lastDay, snapshotDay) || !tradableAt(context.market, ticker.timestamp)) return prev
  if (!hasSessionRange(ticker)) return prev
  const { open, high, low } = ticker
  const openTime = dayAnchorMs(snapshotDay)
  const forming: Kline = {
    openTime,
    open,
    high,
    low,
    close: price,
    volume: barVolume(context.market, ticker, context.source) ?? 0,
    closeTime: openTime + DAY_MS - 1,
  }
  return [...prev, forming]
}

/** 用最新同源快照复原末根；历史接口仍只到上一交易日时保留图上已确认的当日棒。 */
export function restoreFormingBar(rows: Kline[], prev: Kline[], last: TickerSnapshot | null, barSource: string | undefined, context: TickerBarContext): Kline[] {
  if (!last || !DAILY_INTERVALS.has(context.interval ?? '') || !tickerBarMergeable(barSource, last.source)) return rows
  const tail = rows.at(-1)
  const previous = prev.at(-1)
  const tz = MARKET_TIMEZONE[context.market]
  let base = rows
  if (tz && tail && previous && Number.isFinite(tail.openTime) && Number.isFinite(last.ticker.timestamp)) {
    const day = marketLocalDay(tz, last.ticker.timestamp)
    const anchor = dayAnchorMs(day)
    if (previous.openTime === anchor && previous.closeTime === anchor + DAY_MS - 1 &&
        adjacentWeekday(new Date(tail.openTime).toISOString().slice(0, 10), day)) {
      base = [...rows, previous]
    }
  }
  return withTickerBar(base, last.ticker, { ...context, source: last.source })
}
