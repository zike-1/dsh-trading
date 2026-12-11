import { describe, expect, it } from 'vitest'
import { readFile } from 'node:fs/promises'
import { validateCustomScreenerNode } from '@dshtrading/strategies/plugin'
import { mergeOverlayBars } from '../src/local-klines.ts'
import { evaluateNativeZtScreener } from '../src/zt-screener-formulas.ts'

describe('local screener batch engine & Z-ge native formulas', () => {
  it('mergeOverlayBars appends strictly newer daily bars without mutating base', () => {
    const base = [
      { date: 20261204, open: 10, high: 10.5, low: 9.8, close: 10.2, volume: 1000 },
      { date: 20261207, open: 10.2, high: 10.6, low: 10.1, close: 10.5, volume: 1200 },
    ]
    const extra = [
      { date: 20261207, open: 10.2, high: 10.6, low: 10.1, close: 10.5, volume: 1200 },
      { date: 20261208, open: 10.5, high: 11.0, low: 10.4, close: 10.9, volume: 1500 },
    ]
    const merged = mergeOverlayBars(base, extra, [])
    expect(merged).toHaveLength(3)
    expect(merged[2]!.date).toBe(20261208)
    // 若缺口中有除权除息，拒绝拼接未复权增量
    const blocked = mergeOverlayBars(base, extra, [{ date: 20261208, cash: 5, rightsPrice: 0, bonus: 0, rights: 0 }])
    expect(blocked).toHaveLength(2)
  })

  it('validates all 10 custom-screeners.json entries (including 3 improved/new + 3 original Z-ge formulas)', async () => {
    const raw = JSON.parse(
      await readFile('d:/AI/dsh-home/dsh-trading-home/strategies/custom-screeners.json', 'utf8'),
    ) as Array<Record<string, unknown>>
    expect(raw.length).toBeGreaterThanOrEqual(10)
    expect(raw[0]?.id).toBe('scr.zt_super_b1_v2')
    expect(raw[1]?.id).toBe('scr.zt_gold_brick_v2')
    expect(raw[2]?.id).toBe('scr.zt_strong_flat_v1')
    for (const rec of raw) {
      const res = await validateCustomScreenerNode(rec)
      expect(res.ok, `failed screener ${String(rec.id)}: ${res.ok ? '' : res.reason}`).toBe(true)
    }
  })

  it('scr.zt_strong_flat_v1 captures strong-trend flat pullback near white line (>=50亿 & strict white>yellow)', () => {
    const n = 150
    const O = new Float64Array(n)
    const H = new Float64Array(n)
    const L = new Float64Array(n)
    const C = new Float64Array(n)
    const V = new Float64Array(n)
    for (let i = 0; i < n; i++) {
      const c = i < 143 ? 10 + i * 0.08 : 10 + 142 * 0.08 + ((i % 2 === 0 ? 1 : -1) * 0.05)
      C[i] = c
      O[i] = c * (i >= 143 ? 0.999 : 0.996)
      H[i] = Math.max(O[i]!, C[i]!) * 1.005
      L[i] = Math.min(O[i]!, C[i]!) * 0.995
      V[i] = i >= 143 ? 500 : 1400
    }
    const mvSmall = new Float64Array(n).fill(30e8)
    const mvLarge = new Float64Array(n).fill(120e8)
    const turn = new Float64Array(n).fill(1.2)
    expect(evaluateNativeZtScreener('scr.zt_strong_flat_v1', { code: '600519', O, H, L, C, V, floatMv: mvSmall, turnover: turn }, {})).toBeNull()
    const hit = evaluateNativeZtScreener('scr.zt_strong_flat_v1', { code: '600519', O, H, L, C, V, floatMv: mvLarge, turnover: turn }, {})
    expect(hit).not.toBeNull()
    expect(hit!.metrics.floatMvYi).toBe(120)
    expect(hit!.metrics.rangePct).toBeLessThanOrEqual(7)
    expect(hit!.metrics.whiteDist).toBeLessThanOrEqual(2.5)
  })

  it('evaluateNativeZtScreener handles insufficient bars cleanly without throwing', () => {
    const n = 50
    const arr = new Float64Array(n).fill(10)
    const input = { code: '600519', O: arr, H: arr, L: arr, C: arr, V: arr, floatMv: arr, turnover: arr }
    expect(evaluateNativeZtScreener('scr.zt_super_b1_v2', input, {})).toBeNull()
    expect(evaluateNativeZtScreener('scr.zt_gold_brick_v2', input, {})).toBeNull()
    expect(evaluateNativeZtScreener('scr.zt_strong_flat_v1', input, {})).toBeNull()
    expect(evaluateNativeZtScreener('scr.zt_super_b1', input, {})).toBeNull()
    expect(evaluateNativeZtScreener('scr.zt_gold_brick_4', input, {})).toBeNull()
    expect(evaluateNativeZtScreener('scr.zt_gold_brick_fix', input, {})).toBeNull()
  })

  it('scr.zt_super_b1_v2 enforces >=50亿 floatMv by default and allows J<=13 with MACD loose', () => {
    const n = 150
    const O = new Float64Array(n)
    const H = new Float64Array(n)
    const L = new Float64Array(n)
    const C = new Float64Array(n)
    const V = new Float64Array(n)
    // Gentle uptrend then 3-day controlled pullback keeping MACD tight (gap <= 0.5%) while J <= 13
    for (let i = 0; i < n; i++) {
      let c = 10 + i * 0.06
      if (i >= n - 4 && i < n - 1) c = 10 + (n - 5) * 0.06 - (i - (n - 5)) * 0.18
      if (i === n - 1) c = C[n - 2]! * 0.997
      C[i] = c
      O[i] = c * 1.001
      H[i] = Math.max(O[i]!, C[i]!) * 1.004
      L[i] = Math.min(O[i]!, C[i]!) * 0.996
      V[i] = i === n - 1 ? 300 : 1200
    }
    const mvSmall = new Float64Array(n).fill(30e8) // 30亿 < 50亿
    const mvLarge = new Float64Array(n).fill(80e8) // 80亿 >= 50亿
    const turn = new Float64Array(n).fill(1.5)
    expect(evaluateNativeZtScreener('scr.zt_super_b1_v2', { code: '600519', O, H, L, C, V, floatMv: mvSmall, turnover: turn }, {})).toBeNull()
    const hit = evaluateNativeZtScreener('scr.zt_super_b1_v2', { code: '600519', O, H, L, C, V, floatMv: mvLarge, turnover: turn }, {})
    expect(hit).not.toBeNull()
    expect(hit!.metrics.floatMvYi).toBe(80)
    expect(hit!.metrics.jVal).toBeLessThanOrEqual(13)
    expect(hit!.metrics.macdGap).toBeLessThanOrEqual(0.5)
  })

  it('scr.zt_gold_brick_v2 enforces >=50亿 floatMv and <4% maxChgPct and triggers on oversold turn + red brick', () => {
    const n = 150
    const O = new Float64Array(n)
    const H = new Float64Array(n)
    const L = new Float64Array(n)
    const C = new Float64Array(n)
    const V = new Float64Array(n)
    // Uptrend, 3-day shallow pullback (green brick + oversold RSI/J), then +3.2% controlled rebound (strong red brick + RSI turn >= 15)
    for (let i = 0; i < n; i++) {
      let c = 10 + i * 0.06
      if (i >= n - 4 && i < n - 1) c = 10 + (n - 5) * 0.06 - (i - (n - 5)) * 0.22
      if (i === n - 1) c = C[n - 2]! * 1.032
      C[i] = c
      O[i] = i === n - 1 ? C[n - 2]! * 1.002 : c * 1.002
      H[i] = Math.max(O[i]!, C[i]!) * 1.004
      L[i] = Math.min(O[i]!, C[i]!) * 0.996
      V[i] = i === n - 1 ? 1500 : 1000
    }
    const mvSmall = new Float64Array(n).fill(30e8)
    const mvLarge = new Float64Array(n).fill(80e8)
    const turnLow = new Float64Array(n).fill(0.4) // <0.99% turnover should NOT block v2!
    // Blocked when <50亿
    expect(evaluateNativeZtScreener('scr.zt_gold_brick_v2', { code: '600519', O, H, L, C, V, floatMv: mvSmall, turnover: turnLow }, {})).toBeNull()
    // Blocked when maxChgPct=2 (<3.2%)
    expect(evaluateNativeZtScreener('scr.zt_gold_brick_v2', { code: '600519', O, H, L, C, V, floatMv: mvLarge, turnover: turnLow }, { maxChgPct: 2 })).toBeNull()
    // Passes default (>=50亿, <4%, >0.5 brick, MACD loose) even with low turnover 0.4%
    const hit = evaluateNativeZtScreener('scr.zt_gold_brick_v2', { code: '600519', O, H, L, C, V, floatMv: mvLarge, turnover: turnLow }, {})
    expect(hit).not.toBeNull()
    expect(hit!.metrics.floatMvYi).toBe(80)
    expect(hit!.metrics.brickRatio).toBeGreaterThan(0.5)
  })

  it('strictly rejects white-below-yellow stocks in both native engine and custom-screeners.json fallback', async () => {
    const n = 150
    const O = new Float64Array(n)
    const H = new Float64Array(n)
    const L = new Float64Array(n)
    const C = new Float64Array(n)
    const V = new Float64Array(n)
    const bars: Array<{ openTime: number; open: number; high: number; low: number; close: number; volume: number }> = []
    // Clear downtrend: white < yellow, small body, low volume, J <= 13
    for (let i = 0; i < n; i++) {
      const c = 30 - i * 0.08
      C[i] = c
      O[i] = c * 1.001
      H[i] = c * 1.005
      L[i] = c * 0.995
      V[i] = i === n - 1 ? 200 : 1000
      bars.push({ openTime: i * 86400000, open: O[i]!, high: H[i]!, low: L[i]!, close: C[i]!, volume: V[i]! })
    }
    const mvLarge = new Float64Array(n).fill(100e8)
    const turn = new Float64Array(n).fill(1.5)
    const input = { code: '600519', O, H, L, C, V, floatMv: mvLarge, turnover: turn }
    expect(evaluateNativeZtScreener('scr.zt_super_b1_v2', input, { macdMode: 0 })).toBeNull()
    expect(evaluateNativeZtScreener('scr.zt_super_b1', input, {})).toBeNull()
    expect(evaluateNativeZtScreener('scr.zt_gold_brick_v2', input, { macdMode: 0 })).toBeNull()

    // Fallback evaluateSource in custom-screeners.json must also strictly reject white <= yellow
    const raw = JSON.parse(
      await readFile('d:/AI/dsh-home/dsh-trading-home/strategies/custom-screeners.json', 'utf8'),
    ) as Array<{ id: string; evaluateSource: string }>
    for (const id of ['scr.zt_super_b1_v2', 'scr.zt_super_b1', 'scr.zt_gold_brick_v2']) {
      const rec = raw.find(r => r.id === id)
      expect(rec).toBeDefined()
      const fn = new Function(`return (${rec!.evaluateSource})`)() as (b: typeof bars, p: Record<string, number>) => unknown
      expect(fn(bars, { jMax: 20, macdMode: 0 }), `${id} fallback must reject white < yellow`).toBeNull()
    }
  })
})
