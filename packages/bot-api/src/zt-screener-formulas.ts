/**
 * Z 哥旗舰选股公式（后端原生向量化引擎，直接读取本机 gbbq 流通股本与前复权日线，全市场百毫秒级完成）：
 *   1. scr.zt_super_b1_v2   — 知行超级B1（改进版：去RSI3/贴线雕花、J<=13、开MACD宽松、默认>=50亿）
 *   2. scr.zt_gold_brick_v2 — 金砖共振小4（改进版：去条件2/6个冗余B/魔术小数、留拐头B+强红>0.5+涨幅<4%+MACD宽松、默认>=50亿）
 *   3. scr.zt_super_b1      — 知行超级B1（原版，1:1 对齐通达信）
 *   4. scr.zt_gold_brick_4  — 金砖共振小4（原版，1:1 对齐通达信）
 *   5. scr.zt_gold_brick_fix — 金砖修正（原版：补涨幅<4、去共振条件2）
 */

export interface ZtBarsInput {
  code: string // 6 位代码
  O: Float64Array
  H: Float64Array
  L: Float64Array
  C: Float64Array
  V: Float64Array // 手
  floatMv: Float64Array // 元；未知为 NaN
  turnover: Float64Array // %（DYNAINFO(37) * 100）；未知为 NaN
}

export interface ZtFormulaMatch {
  metrics: Record<string, number>
  reason: string
}

// ───────────────────────── 通达信数组原语（与 tdx_formulas.py 1:1 对齐） ─────────────────────────

function codelike(code: string, prefixes: readonly string[]): boolean {
  return prefixes.some(p => code.startsWith(p))
}

function refConst(x: Float64Array, n: number): Float64Array {
  const len = x.length
  const out = new Float64Array(len)
  out.fill(NaN)
  if (n === 0) {
    out.set(x)
    return out
  }
  for (let i = n; i < len; i++) out[i] = x[i - n]!
  return out
}

function refSeries(x: Float64Array, nArr: Float64Array, extraShift = 0): Float64Array {
  const len = x.length
  const out = new Float64Array(len)
  out.fill(NaN)
  for (let i = 0; i < len; i++) {
    const nv = nArr[i]!
    if (!Number.isFinite(nv)) continue
    const idx = i - Math.trunc(nv) - extraShift
    if (idx >= 0 && idx < len) out[i] = x[idx]!
  }
  return out
}

function ma(x: Float64Array, n: number): Float64Array {
  const len = x.length
  const out = new Float64Array(len)
  out.fill(NaN)
  if (len < n) return out
  let sum = 0
  let nanCount = 0
  for (let i = 0; i < len; i++) {
    const v = x[i]!
    if (Number.isNaN(v)) nanCount += 1
    else sum += v
    if (i >= n) {
      const old = x[i - n]!
      if (Number.isNaN(old)) nanCount -= 1
      else sum -= old
    }
    if (i >= n - 1 && nanCount === 0) {
      out[i] = sum / n
    }
  }
  return out
}

function recursiveAvg(x: Float64Array, alphaNum: number, alphaDen: number): Float64Array {
  const len = x.length
  const out = new Float64Array(len)
  out.fill(NaN)
  let start = -1
  for (let i = 0; i < len; i++) {
    if (!Number.isNaN(x[i]!)) {
      start = i
      break
    }
  }
  if (start < 0) return out
  let y = x[start]!
  out[start] = y
  const keep = alphaDen - alphaNum
  for (let i = start + 1; i < len; i++) {
    const v = x[i]!
    if (!Number.isNaN(v)) {
      y = (alphaNum * v + keep * y) / alphaDen
    }
    out[i] = y
  }
  return out
}

function sma(x: Float64Array, n: number, m: number): Float64Array {
  return recursiveAvg(x, m, n)
}

function ema(x: Float64Array, n: number): Float64Array {
  return recursiveAvg(x, 2, n + 1)
}

function hhv(x: Float64Array, n: number): Float64Array {
  const len = x.length
  const out = new Float64Array(len)
  for (let i = 0; i < len; i++) {
    const start = n > 0 ? Math.max(0, i - n + 1) : 0
    let best = NaN
    for (let k = start; k <= i; k++) {
      const v = x[k]!
      if (!Number.isNaN(v) && (Number.isNaN(best) || v > best)) best = v
    }
    out[i] = best
  }
  return out
}

function llv(x: Float64Array, n: number): Float64Array {
  const len = x.length
  const out = new Float64Array(len)
  for (let i = 0; i < len; i++) {
    const start = n > 0 ? Math.max(0, i - n + 1) : 0
    let best = NaN
    for (let k = start; k <= i; k++) {
      const v = x[k]!
      if (!Number.isNaN(v) && (Number.isNaN(best) || v < best)) best = v
    }
    out[i] = best
  }
  return out
}

function countCond(cond: Uint8Array, n: number): Int32Array {
  const len = cond.length
  const out = new Int32Array(len)
  let acc = 0
  for (let i = 0; i < len; i++) {
    acc += cond[i] ? 1 : 0
    if (n > 0 && i >= n) acc -= cond[i - n] ? 1 : 0
    out[i] = acc
  }
  return out
}

function everyCond(cond: Uint8Array, n: number): Uint8Array {
  const cnt = countCond(cond, n)
  const out = new Uint8Array(cond.length)
  for (let i = n - 1; i < cond.length; i++) {
    out[i] = cnt[i] === n ? 1 : 0
  }
  return out
}

function existCond(cond: Uint8Array, n: number): Uint8Array {
  const cnt = countCond(cond, n)
  const out = new Uint8Array(cond.length)
  for (let i = 0; i < cond.length; i++) out[i] = cnt[i]! > 0 ? 1 : 0
  return out
}

function crossArr(a: Float64Array, b: Float64Array): Uint8Array {
  const out = new Uint8Array(a.length)
  for (let i = 1; i < a.length; i++) {
    out[i] = a[i]! > b[i]! && a[i - 1]! <= b[i - 1]! ? 1 : 0
  }
  return out
}

function barsLast(cond: Uint8Array): Float64Array {
  const out = new Float64Array(cond.length)
  out.fill(NaN)
  let last = -1
  for (let i = 0; i < cond.length; i++) {
    if (cond[i]) last = i
    if (last >= 0) out[i] = i - last
  }
  return out
}

function hhvBars(x: Float64Array, n: number): Float64Array {
  const len = x.length
  const out = new Float64Array(len)
  out.fill(NaN)
  for (let i = 0; i < len; i++) {
    const start = Math.max(0, i - n + 1)
    let best = -Infinity
    let bestOffset = -1
    // 并列取最近一根（从 i 往回扫，严格大于才更新）
    for (let k = i; k >= start; k--) {
      const v = x[k]!
      if (!Number.isNaN(v) && v > best) {
        best = v
        bestOffset = i - k
      }
    }
    if (bestOffset >= 0) out[i] = bestOffset
  }
  return out
}

function divSafe(a: number, b: number): number {
  return b === 0 ? NaN : a / b
}

// ───────────────────────── 1. 知行超级B1（V1207 原版） ─────────────────────────

export function evalZhixingSuperB1(b: ZtBarsInput, params: Record<string, number>): ZtFormulaMatch | null {
  const { C, O, H, L, V, floatMv, code } = b
  const n = C.length
  if (n < 120) return null
  if (codelike(code, ['200', '900'])) return null

  const last = n - 1
  if (!(C[last]! > 0 && V[last]! > 0)) return null

  const mvMin = params.mvMin ?? 50
  const jx = params.jMax ?? 0
  const mf = Math.trunc(params.macdMode ?? 0)
  const highVolBoard = codelike(code, ['30', '68', '4', '8', '92'])
  const zhangLimit = highVolBoard ? 6 : 4
  const zhenLimit = highVolBoard ? 8 : 5

  const mvNow = floatMv[last]!
  if (mvMin > 0 && !(mvNow >= mvMin * 1e8)) return null

  const white = ema(ema(C, 10), 10)
  const ma3 = ma(C, 3), ma6 = ma(C, 6), ma12 = ma(C, 12), ma24 = ma(C, 24)
  const ma14 = ma(C, 14), ma28 = ma(C, 28), ma57 = ma(C, 57), ma114 = ma(C, 114)
  const bbi = new Float64Array(n)
  const yellow = new Float64Array(n)
  for (let i = 0; i < n; i++) {
    bbi[i] = (ma3[i]! + ma6[i]! + ma12[i]! + ma24[i]!) / 4
    yellow[i] = (ma14[i]! + ma28[i]! + ma57[i]! + ma114[i]!) / 4
  }

  let yellowUpCnt = 0
  for (let k = Math.max(1, last - 2); k <= last; k++) {
    if (yellow[k]! >= yellow[k - 1]!) yellowUpCnt += 1
  }
  const trendOk = white[last]! >= yellow[last]! && yellowUpCnt >= 2 && C[last]! >= yellow[last]! * 0.98
  if (!trendOk) return null

  const ll9 = llv(L, 9)
  const hh9 = hhv(H, 9)
  const rsv9 = new Float64Array(n)
  for (let i = 0; i < n; i++) {
    rsv9[i] = hh9[i] === ll9[i] ? 50 : divSafe(C[i]! - ll9[i]!, hh9[i]! - ll9[i]!) * 100
  }
  const k9 = sma(rsv9, 3, 1)
  const d9 = sma(k9, 3, 1)
  const j9Now = 3 * k9[last]! - 2 * d9[last]!
  const j9Prev = 3 * k9[last - 1]! - 2 * d9[last - 1]!

  const posDiff = new Float64Array(n)
  const absDiff = new Float64Array(n)
  posDiff[0] = NaN
  absDiff[0] = NaN
  for (let i = 1; i < n; i++) {
    const diff = C[i]! - C[i - 1]!
    posDiff[i] = diff > 0 ? diff : 0
    absDiff[i] = Math.abs(diff)
  }
  const rsiNum = sma(posDiff, 3, 1)
  const rsiDen = sma(absDiff, 3, 1)
  const rsi3Now = (rsiNum[last]! / Math.max(rsiDen[last]!, 0.01)) * 100

  const jNegToday = j9Now < jx
  const jTurnUp = j9Prev < jx && j9Now > j9Prev && j9Now < 15
  if (!(jNegToday || jTurnUp)) return null
  if (!(rsi3Now < 40)) return null

  const prevC = C[last - 1]!
  const dayZhen = ((H[last]! - L[last]!) / Math.max(prevC, 0.01)) * 100
  const dayChgAbs = (Math.abs(C[last]! - prevC) / Math.max(prevC, 0.01)) * 100
  if (!(dayZhen <= zhenLimit && dayChgAbs <= zhangLimit)) return null

  const v5 = ma(V, 5)[last]!
  const v20 = ma(V, 20)[last]!
  const shrink = V[last]! < v20 && (V[last]! <= v5 || V[last]! < V[last - 1]!)
  if (!shrink) return null

  const smallBody = (Math.abs(C[last]! - O[last]!) / Math.max(O[last]!, 0.01)) * 100 <= 1.5
  const extremeShrink = V[last]! <= llv(V, 20)[last]!

  const wNow = white[last]!
  const bbiNow = bbi[last]!
  const yNow = yellow[last]!
  const distW = (Math.abs(C[last]! - wNow) / Math.max(wNow, 0.01)) * 100
  const lowDistW = (Math.abs(L[last]! - wNow) / Math.max(wNow, 0.01)) * 100
  const distBbi = (Math.abs(C[last]! - bbiNow) / Math.max(bbiNow, 0.01)) * 100
  const lowDistBbi = (Math.abs(L[last]! - bbiNow) / Math.max(bbiNow, 0.01)) * 100
  const distY = (Math.abs(C[last]! - yNow) / Math.max(yNow, 0.01)) * 100

  const nearW = (C[last]! >= wNow && (distW <= 3 || lowDistW <= 1)) || (C[last]! < wNow && distW <= 1)
  const nearBbi = (C[last]! >= bbiNow && (distBbi <= 2 || lowDistBbi <= 1)) || (C[last]! < bbiNow && distBbi <= 1)
  const nearY = (C[last]! >= yNow && distY <= 2) || (C[last]! < yNow && distY <= 1)
  if (!(smallBody || nearW || nearBbi || nearY || extremeShrink)) return null

  if (mf > 0) {
    const ema12 = ema(C, 12)
    const ema26 = ema(C, 26)
    const dif = new Float64Array(n)
    for (let i = 0; i < n; i++) dif[i] = ema12[i]! - ema26[i]!
    const dea = ema(dif, 9)
    const diffRate = new Float64Array(n)
    for (let i = 0; i < n; i++) {
      const bearGap = Math.max(dea[i]! - dif[i]!, 0)
      diffRate[i] = (bearGap / Math.max(Math.abs(C[i]!), 0.01)) * 100
    }
    const max3 = Math.max(diffRate[last]!, diffRate[last - 1]!, diffRate[last - 2]!)
    const expanding = diffRate[last]! > diffRate[last - 1]! && diffRate[last - 1]! > diffRate[last - 2]!
    const ok = mf === 1
      ? diffRate[last]! <= 0.5
      : mf === 2
        ? max3 <= 0.5 && !expanding
        : max3 <= 0.2 && diffRate[last]! <= diffRate[last - 1]! && diffRate[last - 1]! <= diffRate[last - 2]!
    if (!ok) return null
  }

  const yellowDist = ((C[last]! - yNow) / yNow) * 100
  const mvYi = Number.isFinite(mvNow) ? mvNow / 1e8 : NaN
  const tags: string[] = []
  if (jNegToday) tags.push(`负J(${j9Now.toFixed(1)})`)
  else tags.push(`负J拐头(${j9Prev.toFixed(1)}→${j9Now.toFixed(1)})`)
  if (extremeShrink) tags.push('20日极缩')
  else if (nearW || nearBbi || nearY) tags.push('回踩支撑')
  else tags.push('小实体')
  return {
    metrics: {
      jVal: Number(j9Now.toFixed(1)),
      rsi3: Number(rsi3Now.toFixed(1)),
      yellowDist: Number(yellowDist.toFixed(2)),
      floatMvYi: Number.isFinite(mvYi) ? Number(mvYi.toFixed(1)) : NaN,
    },
    reason: `原版知行超级B1 · ${tags.join(' + ')}`,
  }
}

// ───────────────────────── 2 & 3. 金砖共振小4 / 金砖修正（原版） ─────────────────────────

export function evalJinzhuanGongzhen(
  b: ZtBarsInput,
  options: { maxChgPct: number | null; useCond2: boolean; label: string },
): ZtFormulaMatch | null {
  const { C, O, H, L, V, turnover, code } = b
  const n = C.length
  if (n < 120) return null
  const last = n - 1

  // 快速前置过滤：换手率与涨幅上限（先筛掉 70% 不符合的标的，大幅提速）
  const turnNow = turnover[last]!
  if (!(turnNow / 100 >= 0.0099)) return null
  const chgPct = ((C[last]! / C[last - 1]!) - 1) * 100
  if (options.maxChgPct !== null && !(chgPct < options.maxChgPct)) return null

  // 砖型图
  const hh4 = hhv(H, 4)
  const ll4 = llv(L, 4)
  const var1a = new Float64Array(n)
  const var3a = new Float64Array(n)
  for (let i = 0; i < n; i++) {
    const span = hh4[i]! - ll4[i]!
    var1a[i] = divSafe(hh4[i]! - C[i]!, span) * 100 - 90
    var3a[i] = divSafe(C[i]! - ll4[i]!, span) * 100
  }
  const var2a = sma(var1a, 4, 1)
  const var4a = sma(var3a, 6, 1)
  const var5a = sma(var4a, 6, 1)
  const brick = new Float64Array(n)
  for (let i = 0; i < n; i++) {
    const v6 = (var5a[i]! + 100) - (var2a[i]! + 100)
    brick[i] = v6 > 4 ? v6 - 4 : 0
  }

  // 快速前置过滤：强红（今红 & 昨绿 & 吞没 > 0.666）
  const isRedNow = brick[last]! > brick[last - 1]!
  const prevGreen = brick[last - 1]! <= brick[last - 2]!
  if (!(isRedNow && prevGreen)) return null
  const redLen = brick[last]! - brick[last - 1]!
  const prevGreenLen = brick[last - 2]! - brick[last - 1]!
  const brickRatio = prevGreenLen > 0 ? divSafe(redLen, prevGreenLen) : 0
  if (!(brickRatio > 0.666)) return null

  // 趋势与上影线前置过滤
  const white = ema(ema(C, 10), 10)
  const ma14 = ma(C, 14), ma28 = ma(C, 28), ma57 = ma(C, 57), ma114 = ma(C, 114)
  const yellow = new Float64Array(n)
  for (let i = 0; i < n; i++) yellow[i] = (ma14[i]! + ma28[i]! + ma57[i]! + ma114[i]!) / 4
  const trendOk = white[last]! >= yellow[last]! * 0.995
    && yellow[last]! >= yellow[last - 1]! * 0.997
    && C[last]! >= yellow[last]! * 0.997
  if (!trendOk) return null

  const shadowDen = H[last]! - Math.min(L[last]!, C[last - 1]!)
  const upperShadowOk = (C[last]! >= O[last]! || C[last]! > C[last - 1]!)
    && (1 - (H[last]! - C[last]!) / (shadowDen === 0 ? 1 : shadowDen)) > 0.618
  if (!upperShadowOk) return null

  // 完整计算 SHORT / LONG / BBI / J / RSI / 动能 / 存在B
  const hhC3 = hhv(C, 3), llL3 = llv(L, 3)
  const hhC31 = hhv(C, 31), llL31 = llv(L, 31)
  const SHORT = new Float64Array(n)
  const LONG = new Float64Array(n)
  for (let i = 0; i < n; i++) {
    const d3 = hhC3[i]! - llL3[i]!
    SHORT[i] = (100 * (C[i]! - llL3[i]!)) / (d3 === 0 ? 1 : d3)
    const d31 = hhC31[i]! - llL31[i]!
    LONG[i] = (100 * (C[i]! - llL31[i]!)) / (d31 === 0 ? 1 : d31)
  }

  const ma3 = ma(C, 3), ma6 = ma(C, 6), ma12 = ma(C, 12), ma24 = ma(C, 24), ma60 = ma(C, 60)
  const BBI = new Float64Array(n)
  for (let i = 0; i < n; i++) BBI[i] = (ma3[i]! + ma6[i]! + ma12[i]! + ma24[i]!) / 4

  const hh9 = hhv(H, 9), ll9 = llv(L, 9)
  const rsv = new Float64Array(n)
  for (let i = 0; i < n; i++) rsv[i] = divSafe(C[i]! - ll9[i]!, hh9[i]! - ll9[i]!) * 100
  const K = sma(rsv, 3, 1)
  const D = sma(K, 3, 1)
  const J = new Float64Array(n)
  for (let i = 0; i < n; i++) J[i] = 3 * K[i]! - 2 * D[i]!

  const temp1 = new Float64Array(n)
  const temp2 = new Float64Array(n)
  temp1[0] = NaN
  temp2[0] = NaN
  for (let i = 1; i < n; i++) {
    const diff = C[i]! - C[i - 1]!
    temp1[i] = diff > 0 ? diff : 0
    temp2[i] = Math.abs(diff)
  }
  const s1 = sma(temp1, 3, 1)
  const s2 = sma(temp2, 3, 1)
  const RSI = new Float64Array(n)
  for (let i = 0; i < n; i++) RSI[i] = (s1[i]! / (s2[i] === 0 ? 1 : s2[i]!)) * 100

  // 动能（黄柱 / X动能）在最后 1 根的值
  const n1Now = J[last]! - J[last - 1]!
  const n2Now = RSI[last]! - RSI[last - 1]!
  const n1Prev = J[last - 1]! - J[last - 2]!
  const n2Prev = RSI[last - 1]! - RSI[last - 2]!
  const rv1 = V[last - 1]!
  const rv1s = rv1 === 0 ? 1 : rv1
  const volFactor = V[last]! < rv1 * 0.99 ? (1 - (5 * (rv1 - V[last]!)) / rv1s) * 0.8 : 1
  const multRatio = V[last]! / rv1s
  const multBase = multRatio >= 4 ? 1.4 : 0.1 * multRatio + 1
  const multBonus = C[last]! > O[last]! && C[last]! > C[last - 1]! && V[last]! > rv1 * 1.8 ? multBase : 1
  const sDen = H[last]! - Math.min(O[last]!, C[last - 1]!)
  const shadowFactor = C[last]! > C[last - 1]! && C[last]! > O[last]!
    ? (0.75 - (H[last]! - C[last]!) / (sDen === 0 ? 1 : sDen)) * 1.3
    : 1
  const yellowBar = ((n1Now + n2Now) / 2) * shadowFactor * multBonus
  const xMom = C[last]! > O[last]! && C[last]! > C[last - 1]! && (n1Now + n2Now) > (n1Prev + n2Prev)
    ? (((n1Now + n2Now) - (n1Prev + n2Prev)) / 2) * shadowFactor * volFactor * multBonus
    : 0
  if (!(yellowBar >= 10 || xMom >= 10)) return null

  // 宽板（代码前缀或近 200 日有过 > 15% 涨停）
  const codeWide = codelike(code, ['68', '30', '4', '8', '9'])
  const jump15 = new Uint8Array(n)
  for (let i = 1; i < n; i++) jump15[i] = divSafe(C[i]!, C[i - 1]!) > 1.15 ? 1 : 0
  const hasJump200 = existCond(jump15, 200)

  const vday = hhvBars(V, 40)
  const refCVday = refSeries(C, vday, 0)
  const refCVday1 = refSeries(C, vday, 1)
  const refOVday = refSeries(O, vday, 0)

  const hv20 = hhv(V, 20), hv30 = hhv(V, 30), hv50 = hhv(V, 50), lv20 = llv(V, 20)
  const ll20 = llv(L, 20), hh20 = hhv(H, 20), ll14 = llv(L, 14), hh12 = hhv(H, 12)
  const ll50 = llv(L, 50), hh50 = hhv(H, 50)
  const llJ20 = llv(J, 20), llRsi14 = llv(RSI, 14)
  const rj = new Float64Array(n)
  for (let i = 0; i < n; i++) rj[i] = RSI[i]! + J[i]!
  const llRj15 = llv(rj, 15), llRj25 = llv(rj, 25)

  // 各类条件序列（仅需精确算完用于 EXIST(存在B, 2)）
  const singleNeedle = new Uint8Array(n)
  const longGe75 = new Uint8Array(n)
  const shortLe70 = new Uint8Array(n)
  const shortLe50 = new Uint8Array(n)
  const shortLe20 = new Uint8Array(n)
  const closeGeOpen = new Uint8Array(n)
  const closeGtPrev = new Uint8Array(n)
  const yUp999 = new Uint8Array(n)
  const wGtY = new Uint8Array(n)
  const wUp = new Uint8Array(n)
  const bbiUp999 = new Uint8Array(n)
  const bbiUp = new Uint8Array(n)
  const lsDiffGt60 = new Uint8Array(n)

  for (let i = 0; i < n; i++) {
    singleNeedle[i] = (SHORT[i]! <= 20 && LONG[i]! >= 75) || (LONG[i]! - SHORT[i]!) >= 70 ? 1 : 0
    longGe75[i] = LONG[i]! >= 75 ? 1 : 0
    shortLe70[i] = SHORT[i]! <= 70 ? 1 : 0
    shortLe50[i] = SHORT[i]! <= 50 ? 1 : 0
    shortLe20[i] = SHORT[i]! <= 20 ? 1 : 0
    closeGeOpen[i] = C[i]! >= O[i]! ? 1 : 0
    closeGtPrev[i] = i > 0 && C[i]! > C[i - 1]! ? 1 : 0
    yUp999[i] = i > 0 && yellow[i]! >= yellow[i - 1]! * 0.999 ? 1 : 0
    wGtY[i] = white[i]! > yellow[i]! ? 1 : 0
    wUp[i] = i > 0 && white[i]! >= white[i - 1]! ? 1 : 0
    bbiUp999[i] = i > 0 && BBI[i]! >= BBI[i - 1]! * 0.999 ? 1 : 0
    bbiUp[i] = i > 0 && BBI[i]! >= BBI[i - 1]! ? 1 : 0
    lsDiffGt60[i] = (LONG[i]! - SHORT[i]!) > 60 ? 1 : 0
  }

  const cntLong75_8 = countCond(longGe75, 8)
  const cntShort70_7 = countCond(shortLe70, 7)
  const cntShort50_8 = countCond(shortLe50, 8)
  const evLong75_8 = everyCond(longGe75, 8)
  const cntShort50_6 = countCond(shortLe50, 6)
  const cntShort20_7 = countCond(shortLe20, 7)
  const cntNeedle10 = countCond(singleNeedle, 10)
  const cntRed15 = countCond(closeGeOpen, 15)
  const cntUp11 = countCond(closeGtPrev, 11)
  const evYUp13 = everyCond(yUp999, 13)
  const evWGtY20 = everyCond(wGtY, 20)
  const evWUp11 = everyCond(wUp, 11)
  const evBbiUp20 = everyCond(bbiUp999, 20)
  const cntBbiUp25 = countCond(bbiUp, 25)
  const blCrossCY = barsLast(crossArr(C, yellow))
  const existLs60_4 = existCond(lsDiffGt60, 4)

  const hasBAt = (i: number): boolean => {
    if (i < 2) return false
    const wide = codeWide || hasJump200[i] === 1
    const ampLimit = wide ? 8 : 5
    const relax = wide ? 0.9 : 1
    const dayAmp = ((H[i]! - L[i]!) / (L[i] === 0 ? 1 : L[i]!)) * 100
    const rc1 = C[i - 1]!
    const dayAbsChg = (Math.abs(C[i]! - rc1) / (rc1 === 0 ? 1 : rc1)) * 100 * relax
    const upDoji = C[i]! > rc1 && ((Math.abs(C[i]! - O[i]!) / (O[i] === 0 ? 1 : O[i]!)) * 100 * relax) < 1.8

    const jubaopen = cntLong75_8[i]! >= 6 && cntShort70_7[i]! >= 4 && cntShort50_8[i]! >= 1
    const shuangchaji = evLong75_8[i] === 1 && cntShort50_6[i]! >= 2 && cntShort20_7[i]! >= 1
    const redFat = cntRed15[i]! > 7 || cntUp11[i]! > 5

    const notBigGreen = refCVday[i]! >= refCVday1[i]! || refCVday[i]! >= refOVday[i]!
    const bigGreenFar = vday[i]! >= 15 && !notBigGreen
    const greenOk = notBigGreen || bigGreenFar

    const shrink = V[i]! < hv20[i]! * 0.416 || V[i]! < hv50[i]! / 3
    const pullShrink = V[i]! < hv20[i]! * 0.45 || V[i]! < hv50[i]! / 3
    const mildShrink = V[i]! < hv20[i]! * 0.618 || V[i]! < hv50[i]! / 3
    const superShrink = V[i]! < hv30[i]! / 4 || V[i]! < hv50[i]! / 6

    const nearAmp = ((hh20[i]! - ll20[i]!) / (ll20[i] === 0 ? 1 : ll20[i]!)) * 100
    const nearMove = nearAmp >= 15 || ((hh12[i]! - ll14[i]!) / (ll14[i] === 0 ? 1 : ll14[i]!)) * 100 >= 11
    const farAmp = ((hh50[i]! - ll50[i]!) / (ll50[i] === 0 ? 1 : ll50[i]!)) * 100
    const farMove = farAmp >= 30
    const superMove = nearAmp >= 60
    const washMove = cntNeedle10[i]! >= 2 || jubaopen || shuangchaji
    const activeMove = nearMove || farMove || washMove

    const upTrend = white[i]! >= yellow[i]! * 0.999 && (C[i]! >= yellow[i]! || (C[i]! > yellow[i]! * 0.975 && C[i]! > O[i]!))
    const strongTrend = evYUp13[i] === 1 && white[i]! >= white[i - 1]! && evWGtY20[i] === 1 && evWUp11[i] === 1 && redFat
    const superBull = (evBbiUp20[i] === 1 || cntBbiUp25[i]! >= 23) && (nearAmp >= 30 || farAmp > 80) && blCrossCY[i]! > 12

    const distW = (Math.abs(C[i]! - white[i]!) / (C[i] === 0 ? 1 : C[i]!)) * 100
    const lDistW = (Math.abs(L[i]! - white[i]!) / (white[i] === 0 ? 1 : white[i]!)) * 100
    const distBbi = (Math.abs(C[i]! - BBI[i]!) / (C[i] === 0 ? 1 : C[i]!)) * 100
    const lDistBbi = (Math.abs(L[i]! - BBI[i]!) / (BBI[i] === 0 ? 1 : BBI[i]!)) * 100
    const distY = (Math.abs(C[i]! - yellow[i]!) / (yellow[i] === 0 ? 1 : yellow[i]!)) * 100

    const pullW = (C[i]! >= white[i]! && distW <= 2)
      || (C[i]! < white[i]! && distW < 0.8)
      || (C[i]! >= BBI[i]! && distBbi < 2.5 && lDistBbi < 1 && distW <= 3 && dayAbsChg < 1 && C[i]! > rc1)
    const wSupport = C[i]! >= white[i]! && distW < 1.5
    const strongPullHold = (lDistW < 1 || lDistBbi < 0.5) && C[i]! > white[i]! && distW <= 3.5
    const pullY = (C[i]! >= yellow[i]! && (distY <= 1.5 || (distY <= 2 && dayAbsChg < 1)))
      || (C[i]! < yellow[i]! && distY <= 0.8)

    const b1 = upTrend && (RSI[i]! - 15 >= RSI[i - 1]!) && (RSI[i - 1]! < 20 || J[i - 1]! < 14)
      && dayAmp < ampLimit + 0.5 && (dayAbsChg < 2.3 || (upDoji && dayAbsChg < 4))
      && greenOk && activeMove && C[i]! >= yellow[i]!
    const b2 = upTrend && (J[i]! < 14 || RSI[i]! < 23) && (rj[i]! < 55 || J[i] === llJ20[i])
      && dayAmp < ampLimit && (dayAbsChg < 2.5 || upDoji) && greenOk
      && (shrink || (mildShrink && dayAbsChg < 1)) && activeMove
    const b3 = white[i]! > yellow[i]! && C[i]! >= yellow[i]! * 0.99 && yellow[i]! >= yellow[i - 1]!
      && (J[i]! < 13 || RSI[i]! < 21) && rj[i]! < llRj15[i]! * 1.5 && mildShrink && greenOk
      && (
        (Math.abs(C[i]! - O[i]!) * 100) / (O[i] === 0 ? 1 : O[i]!) < 1.5
        || superShrink
        || (mildShrink && V[i]! < lv20[i]! * 1.1 && J[i] === llJ20[i])
        || (mildShrink && (distW < 1.8 || distBbi < 1.5 || distY < 2.8))
      )
      && activeMove
    const b4 = upTrend && (J[i]! < 14 || RSI[i]! < 23) && rj[i]! < 60 && farAmp >= 45
      && (dayAmp < ampLimit || (superMove && dayAmp < ampLimit + 3.2 && C[i]! > O[i]! && C[i]! > white[i]!))
      && ((C[i]! < O[i]! && V[i]! < V[i - 1]! && C[i]! >= yellow[i]!) || C[i]! >= O[i]!)
      && (dayAbsChg < 2 || upDoji) && greenOk && superShrink && activeMove
    const b5 = strongTrend && (J[i]! < 30 || RSI[i]! < 40 || washMove) && rj[i]! < 70
      && (dayAmp < ampLimit + 0.5 || distW < 1 || distBbi < 1) && pullW
      && (dayAbsChg < 2 || (dayAbsChg < 5 && wSupport)) && greenOk && pullShrink && activeMove && L[i]! <= rc1
    const b6 = superBull && (J[i]! < 35 || RSI[i]! < 45 || washMove) && rj[i]! < 80 && rj[i] === llRj25[i]
      && dayAmp < ampLimit + 1 && (dayAbsChg < 2.5 || distW < 2) && strongPullHold && greenOk && activeMove && mildShrink
    const b7 = white[i]! >= yellow[i]! && C[i]! >= yellow[i]! * 0.975 && (J[i]! < 13 || RSI[i]! < 18) && pullY && greenOk
      && (shrink || (mildShrink && (J[i] === llJ20[i] || RSI[i] === llRsi14[i])))
      && yellow[i]! >= yellow[i - 1]! * 0.997 && ma60[i]! >= ma60[i - 1]! && nearAmp >= 11.9 && farAmp >= 19.5
    return b1 || b2 || b3 || b4 || b5 || b6 || b7
  }

  const existB2 = hasBAt(last) || hasBAt(last - 1)
  const cond1 = existB2 || (LONG[last - 1]! > 85 && SHORT[last - 1]! < 30)
  const cond2 = options.useCond2 && (
    (existLs60_4[last] === 1 && LONG[last]! > 85 && SHORT[last]! < 30)
    || (yellowBar > 20 && C[last]! > white[last]!)
    || yellowBar > 30
    || (yellowBar + redLen) > 50
    || xMom > 40
  )
  if (!(cond1 || cond2)) return null

  const yellowDist = ((C[last]! - yellow[last]!) / yellow[last]!) * 100
  const tag = cond1 ? '强红+B1/单针共振' : '强红+高动能共振'
  return {
    metrics: {
      chgPct: Number(chgPct.toFixed(2)),
      turnover: Number(turnNow.toFixed(2)),
      brickRatio: Number(brickRatio.toFixed(2)),
      yellowDist: Number(yellowDist.toFixed(2)),
    },
    reason: `${options.label} · ${tag}（吞没${brickRatio.toFixed(2)}x）`,
  }
}

function checkMacdFilter(C: Float64Array, mf: number): { ok: boolean; gapPct: number } {
  const n = C.length
  const last = n - 1
  const ema12 = ema(C, 12)
  const ema26 = ema(C, 26)
  const dif = new Float64Array(n)
  for (let i = 0; i < n; i++) dif[i] = ema12[i]! - ema26[i]!
  const dea = ema(dif, 9)
  const diffRate = new Float64Array(n)
  for (let i = 0; i < n; i++) {
    const bearGap = Math.max(dea[i]! - dif[i]!, 0)
    diffRate[i] = (bearGap / Math.max(Math.abs(C[i]!), 0.01)) * 100
  }
  const gapPct = diffRate[last]!
  if (mf <= 0) return { ok: true, gapPct }
  const max3 = Math.max(diffRate[last]!, diffRate[last - 1]!, diffRate[last - 2]!)
  const expanding = diffRate[last]! > diffRate[last - 1]! && diffRate[last - 1]! > diffRate[last - 2]!
  const ok = mf === 1
    ? gapPct <= 0.5
    : mf === 2
      ? max3 <= 0.5 && !expanding
      : max3 <= 0.2 && diffRate[last]! <= diffRate[last - 1]! && diffRate[last - 1]! <= diffRate[last - 2]!
  return { ok, gapPct }
}

// ───────────────────────── 4. 知行超级B1（改进版：去过拟合精简） ─────────────────────────

export function evalZhixingSuperB1Improved(b: ZtBarsInput, params: Record<string, number>): ZtFormulaMatch | null {
  const { C, O, H, L, V, floatMv, code } = b
  const n = C.length
  if (n < 120) return null
  if (codelike(code, ['200', '900'])) return null

  const last = n - 1
  if (!(C[last]! > 0 && V[last]! > 0)) return null

  const mvMin = params.mvMin ?? 50
  const jMax = params.jMax ?? 13
  const mf = Math.trunc(params.macdMode ?? 1)
  const highVolBoard = codelike(code, ['30', '68', '4', '8', '92'])
  const zhangLimit = highVolBoard ? 6 : 4
  const zhenLimit = highVolBoard ? 8 : 5

  const mvNow = floatMv[last]!
  if (mvMin > 0 && !(mvNow >= mvMin * 1e8)) return null

  // 1) 波动风控前置（快速淘汰大涨大跌，保留实证最稳的风控骨架）
  const prevC = C[last - 1]!
  const dayZhen = ((H[last]! - L[last]!) / Math.max(prevC, 0.01)) * 100
  const dayChgAbs = (Math.abs(C[last]! - prevC) / Math.max(prevC, 0.01)) * 100
  if (!(dayZhen <= zhenLimit && dayChgAbs <= zhangLimit)) return null

  // 2) 缩量与精简形态（仅保留实证有效的小实体 <= 1.5% 或 20日地量，去掉三线 8 档距离雕花）
  const v5 = ma(V, 5)[last]!
  const v20 = ma(V, 20)[last]!
  if (!(V[last]! < v20 && (V[last]! <= v5 || V[last]! < V[last - 1]!))) return null
  const smallBody = (Math.abs(C[last]! - O[last]!) / Math.max(O[last]!, 0.01)) * 100 <= 1.5
  const extremeShrink = V[last]! <= llv(V, 20)[last]!
  if (!(smallBody || extremeShrink)) return null

  // 3) 知行双线多头稳定（白 >= 黄，近3日黄线至少2日走平向上，收盘不破黄线 2%）
  const white = ema(ema(C, 10), 10)
  const ma14 = ma(C, 14), ma28 = ma(C, 28), ma57 = ma(C, 57), ma114 = ma(C, 114)
  const yellow = new Float64Array(n)
  for (let i = 0; i < n; i++) yellow[i] = (ma14[i]! + ma28[i]! + ma57[i]! + ma114[i]!) / 4

  let yellowUpCnt = 0
  for (let k = Math.max(1, last - 2); k <= last; k++) {
    if (yellow[k]! >= yellow[k - 1]!) yellowUpCnt += 1
  }
  const yNow = yellow[last]!
  if (!(white[last]! > yNow && yellowUpCnt >= 2 && C[last]! >= yNow * 0.98)) return null

  // 4) J 值超跌（还原 <= 13 标准，不再叠加共线反杀的 RSI3 < 40 与昨日负J拐头补丁）
  const ll9 = llv(L, 9)
  const hh9 = hhv(H, 9)
  const rsv9 = new Float64Array(n)
  for (let i = 0; i < n; i++) {
    rsv9[i] = hh9[i] === ll9[i] ? 50 : divSafe(C[i]! - ll9[i]!, hh9[i]! - ll9[i]!) * 100
  }
  const k9 = sma(rsv9, 3, 1)
  const d9 = sma(k9, 3, 1)
  const j9Now = 3 * k9[last]! - 2 * d9[last]!
  if (!(j9Now <= jMax)) return null

  // 5) 开启 MACD 防死叉发散过滤（默认宽松：空头差率 <= 0.50%）
  const macdCheck = checkMacdFilter(C, mf)
  if (!macdCheck.ok) return null

  const yellowDist = ((C[last]! - yNow) / yNow) * 100
  const mvYi = Number.isFinite(mvNow) ? mvNow / 1e8 : NaN
  const shapeTag = extremeShrink && smallBody ? '小实体+20日地量' : extremeShrink ? '20日地量' : '小实体'
  const macdTag = mf > 0 ? `MACD差${macdCheck.gapPct.toFixed(2)}%` : '无MACD过滤'
  return {
    metrics: {
      jVal: Number(j9Now.toFixed(1)),
      macdGap: Number(macdCheck.gapPct.toFixed(2)),
      yellowDist: Number(yellowDist.toFixed(2)),
      floatMvYi: Number.isFinite(mvYi) ? Number(mvYi.toFixed(1)) : NaN,
    },
    reason: `知行超级B1改进版 · 白>黄多头 · J=${j9Now.toFixed(1)} · ${shapeTag} · ${macdTag}`,
  }
}

// ───────────────────────── 5. 金砖共振小4（改进版：去过拟合拐头精简） ─────────────────────────

export function evalJinzhuanImproved(b: ZtBarsInput, params: Record<string, number>): ZtFormulaMatch | null {
  const { C, O, H, L, V, floatMv, code } = b
  const n = C.length
  if (n < 120) return null
  if (codelike(code, ['200', '900'])) return null

  const last = n - 1
  if (!(C[last]! > 0 && V[last]! > 0)) return null

  const mvMin = params.mvMin ?? 50
  const maxChgPct = params.maxChgPct ?? 4
  const brickRatioMin = params.brickRatioMin ?? 0.5
  const mf = Math.trunc(params.macdMode ?? 1)

  const mvNow = floatMv[last]!
  if (mvMin > 0 && !(mvNow >= mvMin * 1e8)) return null

  // 1) 当日涨幅上限（补齐原版漏写的低吸上限，坚决不追高）
  const chgPct = ((C[last]! / C[last - 1]!) - 1) * 100
  if (maxChgPct > 0 && !(chgPct < maxChgPct)) return null

  // 2) 强红砖反转（今红且昨绿，吞没昨绿 > 0.5，去伪精确 0.666）
  const hh4 = hhv(H, 4)
  const ll4 = llv(L, 4)
  const var1a = new Float64Array(n)
  const var3a = new Float64Array(n)
  for (let i = 0; i < n; i++) {
    const span = hh4[i]! - ll4[i]!
    var1a[i] = divSafe(hh4[i]! - C[i]!, span) * 100 - 90
    var3a[i] = divSafe(C[i]! - ll4[i]!, span) * 100
  }
  const var2a = sma(var1a, 4, 1)
  const var4a = sma(var3a, 6, 1)
  const var5a = sma(var4a, 6, 1)
  const brick = new Float64Array(n)
  for (let i = 0; i < n; i++) {
    const v6 = var5a[i]! - var2a[i]!
    brick[i] = v6 > 4 ? v6 - 4 : 0
  }
  const isRedNow = brick[last]! > brick[last - 1]!
  const prevGreen = brick[last - 1]! <= brick[last - 2]!
  if (!(isRedNow && prevGreen)) return null
  const redLen = brick[last]! - brick[last - 1]!
  const prevGreenLen = brick[last - 2]! - brick[last - 1]!
  const brickRatio = prevGreenLen > 0 ? divSafe(redLen, prevGreenLen) : 0
  if (!(brickRatio > brickRatioMin)) return null

  // 3) 干净多头趋势（白 >= 黄、近3日黄线至少2日向上、收盘站稳黄线，去 0.995/0.997 凑数容差）
  const white = ema(ema(C, 10), 10)
  const ma14 = ma(C, 14), ma28 = ma(C, 28), ma57 = ma(C, 57), ma114 = ma(C, 114)
  const yellow = new Float64Array(n)
  for (let i = 0; i < n; i++) yellow[i] = (ma14[i]! + ma28[i]! + ma57[i]! + ma114[i]!) / 4
  let yellowUpCnt = 0
  for (let k = Math.max(1, last - 2); k <= last; k++) {
    if (yellow[k]! >= yellow[k - 1]!) yellowUpCnt += 1
  }
  const yNow = yellow[last]!
  if (!(white[last]! > yNow && yellowUpCnt >= 2 && C[last]! >= yNow)) return null

  // 4) 近 2 日存在「简化超卖拐头 B」（唯一三期样本内外全正的核心骨架，彻底剔除其余 6 个冗余 B 与共振条件 2）
  const hh9 = hhv(H, 9), ll9 = llv(L, 9)
  const rsv = new Float64Array(n)
  for (let i = 0; i < n; i++) rsv[i] = divSafe(C[i]! - ll9[i]!, hh9[i]! - ll9[i]!) * 100
  const K = sma(rsv, 3, 1), D = sma(K, 3, 1)
  const J = new Float64Array(n)
  for (let i = 0; i < n; i++) J[i] = 3 * K[i]! - 2 * D[i]!

  const temp1 = new Float64Array(n), temp2 = new Float64Array(n)
  temp1[0] = NaN
  temp2[0] = NaN
  for (let i = 1; i < n; i++) {
    const diff = C[i]! - C[i - 1]!
    temp1[i] = diff > 0 ? diff : 0
    temp2[i] = Math.abs(diff)
  }
  const s1 = sma(temp1, 3, 1), s2 = sma(temp2, 3, 1)
  const RSI = new Float64Array(n)
  for (let i = 0; i < n; i++) RSI[i] = (s1[i]! / (s2[i] === 0 ? 1 : s2[i]!)) * 100

  const vday = hhvBars(V, 40)
  const refCVday = refSeries(C, vday, 0)
  const refCVday1 = refSeries(C, vday, 1)
  const refOVday = refSeries(O, vday, 0)

  const highVolBoard = codelike(code, ['30', '68', '4', '8', '92'])
  const ampCap = highVolBoard ? 8.5 : 5.5
  const chgCap = highVolBoard ? 6 : 4

  const isTurnB = (i: number): boolean => {
    if (i < 2) return false
    const upT = white[i]! > yellow[i]! && C[i]! >= yellow[i]!
    const prevOversold = RSI[i - 1]! < 20 || J[i - 1]! < 13
    const rsiTurn = (RSI[i]! - RSI[i - 1]!) >= 15
    const amp = ((H[i]! - L[i]!) / Math.max(L[i]!, 0.01)) * 100
    const absChg = (Math.abs(C[i]! - C[i - 1]!) / Math.max(C[i - 1]!, 0.01)) * 100
    const greenOk = refCVday[i]! >= refCVday1[i]! || refCVday[i]! >= refOVday[i]! || vday[i]! >= 15
    return upT && prevOversold && rsiTurn && amp <= ampCap && absChg <= chgCap && greenOk
  }
  const turnToday = isTurnB(last)
  const turnPrev = isTurnB(last - 1)
  if (!(turnToday || turnPrev)) return null

  // 5) MACD 防死叉发散过滤（默认宽松：空头差率 <= 0.50%；去掉反向杀好股的上影线 0.618 与换手 0.99%）
  const macdCheck = checkMacdFilter(C, mf)
  if (!macdCheck.ok) return null

  const yellowDist = ((C[last]! - yNow) / yNow) * 100
  const mvYi = Number.isFinite(mvNow) ? mvNow / 1e8 : NaN
  const turnTag = turnToday ? '今日超卖拐头B' : '昨日超卖拐头B'
  return {
    metrics: {
      chgPct: Number(chgPct.toFixed(2)),
      brickRatio: Number(brickRatio.toFixed(2)),
      yellowDist: Number(yellowDist.toFixed(2)),
      floatMvYi: Number.isFinite(mvYi) ? Number(mvYi.toFixed(1)) : NaN,
    },
    reason: `金砖共振改进版 · 白>黄多头 · 强红(${brickRatio.toFixed(2)}x) + ${turnTag}`,
  }
}

// ───────────────────────── 6. 强趋势横盘贴白线（防漏真龙） ─────────────────────────

export function evalZhixingStrongFlat(b: ZtBarsInput, params: Record<string, number>): ZtFormulaMatch | null {
  const { C, O, H, L, V, floatMv, code } = b
  const n = C.length
  if (n < 120) return null
  if (codelike(code, ['200', '900'])) return null

  const last = n - 1
  if (!(C[last]! > 0 && V[last]! > 0)) return null

  const mvMin = params.mvMin ?? 50
  const flatDays = Math.max(3, Math.min(15, Math.trunc(params.flatDays ?? 5)))
  const maxDistWhitePct = params.maxDistWhitePct ?? 2.5
  const maxRangePct = params.maxRangePct ?? 7
  const mf = Math.trunc(params.macdMode ?? 1)

  const mvNow = floatMv[last]!
  if (mvMin > 0 && !(mvNow >= mvMin * 1e8)) return null

  // 1) 强多头骨架：严格白线 > 黄线、近3日黄线至少2日向上、白线走强向上、收盘站稳黄线
  const white = ema(ema(C, 10), 10)
  const ma14 = ma(C, 14), ma28 = ma(C, 28), ma57 = ma(C, 57), ma114 = ma(C, 114)
  const yellow = new Float64Array(n)
  for (let i = 0; i < n; i++) yellow[i] = (ma14[i]! + ma28[i]! + ma57[i]! + ma114[i]!) / 4

  const wNow = white[last]!
  const yNow = yellow[last]!
  if (!(wNow > yNow && C[last]! >= yNow)) return null

  let yellowUpCnt = 0
  for (let k = Math.max(1, last - 2); k <= last; k++) {
    if (yellow[k]! >= yellow[k - 1]!) yellowUpCnt += 1
  }
  if (yellowUpCnt < 2) return null

  let whiteUpCnt = 0
  for (let k = Math.max(1, last - 4); k <= last; k++) {
    if (white[k]! >= white[k - 1]!) whiteUpCnt += 1
  }
  if (!(whiteUpCnt >= 4 && wNow >= white[last - 4]!)) return null

  // 2) 防僵尸股：近 40 日区间振幅 >= 15%，确保属于活跃走强趋势而非死水横盘
  let hh40 = -Infinity
  let ll40 = Infinity
  for (let k = Math.max(0, last - 39); k <= last; k++) {
    if (H[k]! > hh40) hh40 = H[k]!
    if (L[k]! < ll40) ll40 = L[k]!
  }
  const priorAmp40 = ll40 > 0 ? ((hh40 - ll40) / ll40) * 100 : 0
  if (priorAmp40 < 15) return null

  // 3) 当日控幅 + 紧贴白线上方不破位（不追高也不漏强龙）
  const prevC = C[last - 1]!
  const chgPct = prevC > 0 ? ((C[last]! / prevC) - 1) * 100 : 0
  if (!(chgPct >= -3.0 && chgPct <= 3.5)) return null

  const whiteDist = ((C[last]! - wNow) / wNow) * 100
  if (!(C[last]! >= wNow * 0.99 && whiteDist <= maxDistWhitePct)) return null

  // 4) 近 flatDays 日窄幅横盘且持续守住白线
  let maxFlatC = -Infinity
  let minFlatC = Infinity
  for (let k = last - flatDays + 1; k <= last; k++) {
    if (C[k]! < white[k]! * 0.985) return null
    if (C[k]! > maxFlatC) maxFlatC = C[k]!
    if (C[k]! < minFlatC) minFlatC = C[k]!
  }
  const rangePct = minFlatC > 0 ? ((maxFlatC - minFlatC) / minFlatC) * 100 : 999
  if (rangePct > maxRangePct) return null

  // 5) 温和缩量蓄势（近3日均量 < 20日均量 或 当日量 < 20日高量*0.65，排除高位持续爆量滞涨）
  let sumV20 = 0
  let maxV20 = 0
  for (let k = last - 19; k <= last; k++) {
    sumV20 += V[k]!
    if (V[k]! > maxV20) maxV20 = V[k]!
  }
  const avgV20 = sumV20 / 20
  const avgV3 = (V[last]! + V[last - 1]! + V[last - 2]!) / 3
  const volRatio20 = avgV20 > 0 ? avgV3 / avgV20 : 1
  if (!(avgV3 < avgV20 || (maxV20 > 0 && V[last]! < maxV20 * 0.65))) return null

  // 6) MACD 防死叉发散过滤
  const macdCheck = checkMacdFilter(C, mf)
  if (!macdCheck.ok) return null

  const mvYi = Number.isFinite(mvNow) ? mvNow / 1e8 : NaN
  const bodyPct = O[last]! > 0 ? (Math.abs(C[last]! - O[last]!) / O[last]!) * 100 : 0
  const shrinkTag = avgV3 < avgV20 ? `3日缩量${(volRatio20 * 100).toFixed(0)}%` : '缩量蓄势'
  return {
    metrics: {
      whiteDist: Number(whiteDist.toFixed(2)),
      rangePct: Number(rangePct.toFixed(2)),
      volRatio20: Number((volRatio20 * 100).toFixed(1)),
      floatMvYi: Number.isFinite(mvYi) ? Number(mvYi.toFixed(1)) : NaN,
    },
    reason: `强趋势横盘贴白线 · 白>黄多头 · ${flatDays}日振幅${rangePct.toFixed(1)}% · 距白线${whiteDist >= 0 ? '+' : ''}${whiteDist.toFixed(1)}% · ${shrinkTag}${bodyPct <= 1.5 ? ' · 十字小实体' : ''}`,
  }
}

export const NATIVE_ZT_SCREENER_IDS = new Set([
  'scr.zt_super_b1_v2',
  'scr.zt_gold_brick_v2',
  'scr.zt_strong_flat_v1',
  'scr.zt_super_b1',
  'scr.zt_gold_brick_4',
  'scr.zt_gold_brick_fix',
])

export function evaluateNativeZtScreener(
  screenerId: string,
  b: ZtBarsInput,
  params: Record<string, number>,
): ZtFormulaMatch | null {
  if (screenerId === 'scr.zt_super_b1_v2') {
    return evalZhixingSuperB1Improved(b, params)
  }
  if (screenerId === 'scr.zt_gold_brick_v2') {
    return evalJinzhuanImproved(b, params)
  }
  if (screenerId === 'scr.zt_strong_flat_v1') {
    return evalZhixingStrongFlat(b, params)
  }
  if (screenerId === 'scr.zt_super_b1') {
    return evalZhixingSuperB1(b, params)
  }
  if (screenerId === 'scr.zt_gold_brick_4') {
    const rawCap = params.maxChgPct ?? 0
    const useCond2 = (params.useCond2 ?? 1) >= 1
    return evalJinzhuanGongzhen(b, {
      maxChgPct: rawCap > 0 ? rawCap : null,
      useCond2,
      label: '原版金砖共振小4',
    })
  }
  if (screenerId === 'scr.zt_gold_brick_fix') {
    const rawCap = params.maxChgPct ?? 4
    return evalJinzhuanGongzhen(b, {
      maxChgPct: rawCap > 0 ? rawCap : null,
      useCond2: false,
      label: '原版金砖修正',
    })
  }
  return null
}
