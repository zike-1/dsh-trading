import type { ReplaySignal } from '@dshtrading/api'
import { marketLocalDay, MARKET_TIMEZONE } from './market-time.ts'
import { createObservable } from './store.ts'

export type ReplayChartTarget = 'signal' | 'cross'
export interface ReplayChartFocus {
  signal: ReplaySignal
  symbol: string
  target: ReplayChartTarget
}

export const replayChartFocus = createObservable<ReplayChartFocus | null>(null)
/** 用户在每日报告页签查看非最新历史日期时的日期（YYYY-MM-DD）；最新日或离开报告页签时为 null。 */
export const historicalReportDate = createObservable<string | null>(null)

/** Match exact Shanghai trading dates. A missing session never jumps to a neighbour. */
export function locateReplayBars(bars: readonly { time: number }[], focus: ReplayChartFocus) {
  const day = (time: number) => marketLocalDay(MARKET_TIMEZONE.cn!, time * 1000)
  const signal = bars.findIndex(bar => day(bar.time) === focus.signal.date)
  const cross = focus.signal.crossDate === focus.signal.date
    ? signal
    : bars.findIndex(bar => day(bar.time) === focus.signal.crossDate)
  return { signal, cross, target: focus.target === 'cross' ? cross : signal }
}
