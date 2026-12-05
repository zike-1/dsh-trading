import type { Kline } from '@dshtrading/api'
import type { ZtChartSnapshot, ZtDailyBar } from './tdx-formula.ts'

// Same daily window as QuoteStage, including the full indicator warm-up history.
export const ZT_HK_DAILY_LIMIT = 750
export const ZT_HK_SYMBOL = /^\d{5}\.HK$/
const SNAPSHOT_LIMIT = ZT_HK_DAILY_LIMIT + 1 // The chart can append today's forming ticker bar.

const hkDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Hong_Kong', year: 'numeric', month: '2-digit', day: '2-digit',
})
const hkTime = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Hong_Kong', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
})

export function isZtChartDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const time = Date.parse(value)
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value
}

/** Validate the browser snapshot before forwarding it, preserving every input OHLCV value. */
export function readZtChartSnapshot(value: unknown, symbol: string): ZtChartSnapshot | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const snapshot = value as { symbol?: unknown; bars?: unknown }
  if (typeof snapshot.symbol !== 'string' || snapshot.symbol.trim().toUpperCase() !== symbol ||
      !Array.isArray(snapshot.bars) || snapshot.bars.length === 0 || snapshot.bars.length > SNAPSHOT_LIMIT) return undefined
  const bars: ZtChartSnapshot['bars'] = []
  for (const input of snapshot.bars) {
    if (input === null || typeof input !== 'object') return undefined
    const { date, open, high, low, close, volume } = input as Partial<ZtChartSnapshot['bars'][number]>
    if (!isZtChartDate(date) || date <= (bars.at(-1)?.date ?? '') ||
        !isPositive(open) || !isPositive(high) || !isPositive(low) || !isPositive(close) ||
        typeof volume !== 'number' || !Number.isFinite(volume) || volume < 0 ||
        low > Math.min(open, close) || high < Math.max(open, close)) return undefined
    bars.push({ date, open, high, low, close, volume })
  }
  return { symbol, bars }
}

function isPositive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

export function ztChartSnapshotFromKlines(symbol: string, klines: readonly Kline[]): ZtChartSnapshot | undefined {
  const bars = klines.map(({ openTime, open, high, low, close, volume }) => ({
    date: hkDate.format(openTime), open, high, low, close, volume,
  }))
  return readZtChartSnapshot({ symbol, bars }, symbol)
}

/** Treat today's bar as forming until the HK closing auction is over. */
export function ztHkDailyBarState(date: string, now: Date): ZtDailyBar['state'] | 'future' {
  const today = hkDate.format(now)
  if (date > today) return 'future'
  return date === today && hkTime.format(now) < '16:10' ? 'forming' : 'closed'
}

/** The chart may still hold a forming snapshot after the closing auction. */
export function ztHkSnapshotNeedsClose(date: string, now: Date): boolean {
  return date === hkDate.format(now) && ztHkDailyBarState(date, now) === 'closed'
}
