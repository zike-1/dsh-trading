import { describe, expect, it } from 'vitest'
import { locateReplayBars, type ReplayChartFocus } from '../src/client/replay-chart-focus.ts'

describe('历史回放定位', () => {
  it('用户按上海交易日定位信号或站上日时不会跳到相邻日线', () => {
    // Given 第一根日线时间是前一天的 UTC 晚间。
    const bars = ['2026-06-09T16:00:00Z', '2026-06-11T01:30:00Z'].map(date => ({ time: Date.parse(date) / 1000 }))
    const focus: ReplayChartFocus = {
      symbol: '000791.SZ', target: 'signal',
      signal: { code: '000791', name: '甘肃能源', date: '2026-06-11', crossDate: '2026-06-10',
        industry: 'power', daysAbove: 2, returns: { 2: 1, 3: 2 } },
    }
    // When 用户选中同一笔信号的两个日期。
    const signal = locateReplayBars(bars, focus)
    const cross = locateReplayBars(bars, { ...focus, target: 'cross' })
    // Then 本地交易日命中正确，缺失的日线返回未找到。
    expect(signal).toEqual({ signal: 1, cross: 0, target: 1 })
    expect(cross).toEqual({ signal: 1, cross: 0, target: 0 })
    expect(locateReplayBars(bars.slice(1), { ...focus, target: 'cross' })).toEqual({ signal: 0, cross: -1, target: -1 })
  })
})
