/**
 * Z哥诊断浮层与数据新鲜度（2026-11-04；港股作参考）。
 *
 * - 诊断浮层：图表工具条「Z哥诊断」打开，浮在 K 线右上角，不挤占图表。经桥 POST /zt/review
 *   让 zettaranc 技能按每日报告同一套规则算出要点（选股规则、砖块、B1、卖出信号、黄白线、BOLL、
 *   活跃市值），几秒出结果，不用大模型。「复制给 Z哥」把卡片整理成一段提问放进剪贴板（宿主没有
 *   往对话框预填文字的接口），角色据此解读，不必自己一步步跑命令。港股按同一套规则算，只作参考，
 *   卡片标出港股参考属性，复制诊断时带上规则适用范围。
 * - 数据新鲜度：图表下方一行，写明日线本地通达信到哪天、之后是否来自行情接口、活跃市值到哪天。
 *
 * 视觉沿用每日 HTML 报告（zt-ui.module.css）。
 */
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { createPortal } from 'react-dom'
import { fetchDataStatus, runZtReview, type ClientDataStatus, type ClientZtAmv, type ClientZtReview, type ClientZtReviewItem, type ClientZtStockView, type ZtDailyBar } from './api.ts'
import type { MarketLocaleKey } from './contract.ts'
import { marketLocalDay } from './market-time.ts'
import { getMarketSessionStatus } from './market-status.ts'
import type { Kline } from './types.ts'
import { Bricks, StockHead, isoDate, reasonTagClass } from './ZtUi.tsx'
import ui from './zt-ui.module.css'

export type ZtTranslate = (key: MarketLocaleKey, params?: Record<string, unknown>) => string

const dash = (value: string | undefined): string => (value !== undefined && value !== '' ? value : '—')

export interface DiagnosisLine {
  label: string
  value: string
}

/** 卡片标题行（复制给 Z哥的文字用）：名称、代码、数据日期、收盘与涨跌。 */
export function diagnosisHeader(t: ZtTranslate, item: ClientZtReviewItem, forming = false): string {
  const view = item.view
  return t(forming ? 'zt.formingAsOf' : 'zt.asOf', {
    name: item.name || item.code,
    code: item.code,
    date: isoDate(view.as_of),
    close: view.close ?? '—',
    pct: view.pct_chg ?? '—',
  })
}

function amvText(t: ZtTranslate, amv: ClientZtAmv | null): string {
  if (!amv?.state) return t('zt.none')
  const base = t('zt.amvState', {
    state: amv.state.toUpperCase() === 'BULL' ? t('amv.bull') : t('amv.bear'),
    days: amv.days_in_state ?? '—',
    since: amv.since ?? '—',
    date: amv.date ?? '—',
  })
  return amv.macd_phase && amv.macd_phase_code !== 'INSUFFICIENT'
    ? `${base} · MACD:${amv.macd_phase}`
    : base
}

function priceLines(t: ZtTranslate, view: ClientZtStockView, forming = false): string[] {
  const close = view.close
  if (close === undefined || !Number.isFinite(close) || close <= 0) return ['—']
  return (['white', 'yellow'] as const).map(key => {
    const value = view[key]
    if (value === undefined || !Number.isFinite(value) || value <= 0) return t(`zt.${key}`) + ' —'
    const prefix = forming ? 'live' : 'price'
    const relation = close > value ? 'Above' : close < value ? 'Below' : 'At'
    return t('zt.priceLine', { line: t(`zt.${key}`), value: Number(value.toFixed(3)), relation: t(`zt.${prefix}${relation}`) })
  })
}

function earlierSells(view: ClientZtStockView): string[] {
  return (view.sells ?? []).flatMap(label => {
    const days = (view.sell_dates?.[label] ?? []).filter(day => day !== view.as_of)
    if (days.length) return [`${label} (${days.map(day => isoDate(day).slice(5)).join(', ')})`]
    return view.sells_today?.includes(label) ? [] : [label]
  })
}

function holdingCondition(t: ZtTranslate, view: ClientZtStockView): string {
  if (!view.flyaway) return ''
  // A fourth-brick event is a one-off holding rule, including when viewing a past close.
  if (view.flyaway.includes('第四块红砖')) { // i18n-allow: match the skill's existing wire value, independent of the UI language
    return view.brick_trend === 'RED' && view.red_bricks === 4 ? t('zt.fourthBrick') : ''
  }
  return view.flyaway
}

function hasDiagnosis(item: ClientZtReviewItem | undefined): boolean {
  return !!item?.view && !item.view.error && item.status !== 'stale'
}

function b1Text(t: ZtTranslate, view: ClientZtStockView, forming: boolean): string {
  return view.b1_today
    ? t(forming ? 'zt.formingB1' : 'zt.b1Today', { kind: view.b1_today, streak: view.b1_streak ?? 1 })
    : t(forming ? 'zt.formingB1None' : 'zt.b1None')
}

/** 卡片各行与复制给 Z 哥的文字沿用相同的日线状态。 */
export function diagnosisLines(t: ZtTranslate, item: ClientZtReviewItem, amv: ClientZtAmv | null, forming = false): DiagnosisLine[] {
  const view = item.view
  const b1 = [b1Text(t, view, forming), view.b1_today && view.b1_text].filter(Boolean).join(' · ')
  const lines: DiagnosisLine[] = [
    {
      label: t('zt.label.verdict'),
      value: item.kept ? t('zt.verdictKept', { reasons: item.reasons.join(' · ') || '—' }) : t('zt.verdictDropped', { reason: item.reason }),
    },
    { label: t('zt.label.brick'), value: [view.brick, view.brick_action].filter(Boolean).join(' · ') || '—' },
    { label: t('zt.label.b1'), value: b1 },
    { label: t('zt.label.add'), value: dash(view.add_verdict) },
    { label: t(forming ? 'zt.formingSells' : 'zt.signalSession'), value: view.sells_today?.join(' · ') || (view.sells_today === undefined ? '—' : t('zt.none')) },
    { label: t('zt.sellHistory'), value: earlierSells(view).join(' · ') || t('zt.none') },
    { label: t('zt.label.line'), value: priceLines(t, view, forming).join(' · ') },
    { label: t('zt.label.boll'), value: `${dash(view.boll_day)} / ${dash(view.boll_week)}` },
    { label: t('zt.holdingRule'), value: dash(holdingCondition(t, view)) },
    { label: t('zt.label.macd'), value: view.macd_veto ? t('zt.macdVeto') : t('zt.none') },
    { label: t('zt.label.amv'), value: amvText(t, amv) },
  ]
  if (view.ma240_pressure) {
    lines.push({
      label: '年线压制', // i18n-allow
      value: `⚠ ${view.ma240_pressure}`,
    })
  } else if (view.ma240 !== undefined && view.ma240 > 0 && view.ma240_dist_pct !== undefined && view.ma240_dist_pct !== null) {
    lines.push({
      label: '年线参考', // i18n-allow
      value: `MA240 ${Number(view.ma240.toFixed(3))}（距年线 ${view.ma240_dist_pct >= 0 ? '+' : ''}${view.ma240_dist_pct.toFixed(1)}%）`, // i18n-allow
    })
  }
  const bearB2Reason = view.b2_disabled_reason || (amv?.state?.toUpperCase() === 'BEAR' ? '0AMV空头区间，按纪律禁用B2（仅防守或极小仓低吸）' : '') // i18n-allow
  if (bearB2Reason) {
    lines.push({
      label: '空头纪律', // i18n-allow
      value: `🚫 ${bearB2Reason}`,
    })
  }
  if (view.b1_flaws && view.b1_flaws.length > 0) {
    lines.push({
      label: 'B1瑕疵', // i18n-allow
      value: `${view.b1_flaws.join(' · ')}${(view.b1_flaw_penalty ?? 0) > 0 ? `（扣${view.b1_flaw_penalty}分）` : ''}`, // i18n-allow
    })
  }
  if (view.dual_stop?.structure_stop !== undefined) {
    const ds = view.dual_stop
    lines.push({
      label: '双硬止损', // i18n-allow
      value: `结构 ${ds.structure_stop.toFixed(2)} · -7% ${ds.hard_stop_half !== undefined ? ds.hard_stop_half.toFixed(2) : '—'} · -9.5% ${ds.hard_stop_clear !== undefined ? ds.hard_stop_clear.toFixed(2) : '—'}`, // i18n-allow
    })
  }
  if (view.kelly_sizing?.summary) {
    lines.push({
      label: '仓位上限', // i18n-allow
      value: view.kelly_sizing.summary,
    })
  }
  return lines
}

/** 复制给 Z哥角色的提问：卡片全文（港股带上参考说明）+「直接据此解读，不要再调用工具重算」。 */
export function diagnosisPrompt(t: ZtTranslate, item: ClientZtReviewItem, amv: ClientZtAmv | null, forming = false): string {
  const lines = [diagnosisHeader(t, item, forming), ...diagnosisLines(t, item, amv, forming).map(line => `${line.label}: ${line.value}`), ...(item.notes ?? [])]
  return t('zt.prompt', { name: item.name || item.code, code: item.code, card: lines.join('\n') })
}

/** 诊断用的是本地日线最后一根：不是今天的就写明「MM-DD 收盘」，免得和顶部的实时价对不上。 */
export function closeNote(t: ZtTranslate, asOf: string | undefined, now: Date = new Date()): string | undefined {
  const today = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`
  if (asOf === undefined || !/^\d{8}$/.test(asOf) || asOf === today) return undefined
  return t('zt.closeOf', { date: `${asOf.slice(4, 6)}-${asOf.slice(6)}` })
}

/** 剪贴板接口被拒（权限策略、内嵌浏览器）时的退路：选中一个看不见的文本框再执行复制。 */
export function legacyCopy(text: string): boolean {
  const area = document.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.style.position = 'fixed'
  area.style.opacity = '0'
  document.body.appendChild(area)
  area.select()
  try {
    return typeof document.execCommand === 'function' && document.execCommand('copy')
  } catch {
    return false
  } finally {
    area.remove()
  }
}

const POS_KEY = 'dshtrading.ztCard.pos'

/**
 * 已算过的诊断结果（按代码，页面打开期间有效）：切到别的股票再切回来直接显示，不重算；
 * 「重新计算」可主动刷新。计算时刻用于缓存失效判断。
 */
const reviewCache = new Map<string, { result: ClientZtReview; at: number }>()

/** 测试用：清空缓存。 */
export function clearZtReviewCache(): void {
  reviewCache.clear()
}

/** 收盘后补当天 K 线与技能侧 QUOTE_AFTER (15:05) 对齐：15:05 前算出的缓存到了 15:05 之后立即失效重算。 */
const AFTER_CLOSE_MINUTES = 15 * 60 + 5

/**
 * 缓存的诊断还能不能用：同一个自然日、且没有跨过收盘补线窗口（15:05 之前算的，到了 15:05 之后要按收盘数据重算）。
 * 否则早上或 15:00-15:04 刚收盘打开看到的旧数据会被锁死在缓存里。
 */
export function cacheStillFresh(computedAt: number, now: number = Date.now()): boolean {
  const a = new Date(computedAt)
  const b = new Date(now)
  if (a.toDateString() !== b.toDateString()) return false
  const minutes = (d: Date): number => d.getHours() * 60 + d.getMinutes()
  return !(minutes(a) < AFTER_CLOSE_MINUTES && minutes(b) >= AFTER_CLOSE_MINUTES)
}

interface Pos { x: number; y: number }

/** 记住的浮窗位置（拖过才有）；读不到 / 无效 = null，用默认的右上方。 */
function readPos(): Pos | null {
  try {
    const raw = JSON.parse(localStorage.getItem(POS_KEY) ?? 'null') as Partial<Pos> | null
    return raw !== null && Number.isFinite(raw.x) && Number.isFinite(raw.y) ? { x: raw.x!, y: raw.y! } : null
  } catch {
    return null
  }
}

function writePos(pos: Pos | null): void {
  try {
    if (pos === null) localStorage.removeItem(POS_KEY)
    else localStorage.setItem(POS_KEY, JSON.stringify(pos))
  } catch {
    // 存不了（隐私模式等）就只在本次打开期间有效
  }
}

/** 浮窗留在视口里：至少露出标题栏。 */
export function clampPos(pos: Pos, width: number, viewport: { width: number; height: number }, height = 40): Pos {
  return {
    x: Math.min(Math.max(0, pos.x), Math.max(0, viewport.width - width)),
    y: Math.min(Math.max(0, pos.y), Math.max(0, viewport.height - height)),
  }
}

export interface ZtDiagnosisCardProps {
  t: ZtTranslate
  /** 600036.SH / 00700.HK 形式。 */
  symbol: string
  /** 工作台里的股票名（技能读不到港股简称时用它）。 */
  name?: string | undefined
  chartDate?: string | undefined
  /** 历史回放或历史日报指定的目标日期（YYYY-MM-DD）；提供时按该日截断日线做历史复盘诊断。 */
  targetDate?: string | undefined
  chartBars?: readonly Kline[] | null
  anchor?: HTMLButtonElement | null
  onClose(): void
}

export function ZtDiagnosisCard({ t, symbol, name, chartDate, targetDate, chartBars, anchor, onClose }: ZtDiagnosisCardProps) {
  const [state, setState] = useState<ClientZtReview | null | 'loading'>('loading')
  const [note, setNote] = useState('')
  const [round, setRound] = useState(0)
  /** 「重新计算」点过：下一次请求跳过缓存（只作用一次，换股票后照常先查缓存）。 */
  const forceRef = useRef(false)
  const hk = symbol.toUpperCase().endsWith('.HK')
  const barsRef = useRef(chartBars)
  barsRef.current = chartBars
  const hasChart = !!chartBars?.length
  const [pos, setPos] = useState<Pos | null>(readPos)
  const cardRef = useRef<HTMLElement | null>(null)
  const dragCleanup = useRef<(() => void) | null>(null)

  useLayoutEffect(() => {
    const card = cardRef.current
    if (!card) return
    const fit = (): void => {
      const bounds = card.getBoundingClientRect()
      setPos(previous => {
        if (!previous) return null
        const next = clampPos(previous, bounds.width, { width: window.innerWidth, height: window.innerHeight }, bounds.height)
        return next.x === previous.x && next.y === previous.y ? previous : next
      })
    }
    fit()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(fit)
    observer?.observe(card)
    window.addEventListener('resize', fit)
    card.focus({ preventScroll: true })
    return () => {
      dragCleanup.current?.()
      window.removeEventListener('resize', fit)
      observer?.disconnect()
      if (anchor?.isConnected && (card.contains(document.activeElement) || document.activeElement === document.body)) anchor.focus({ preventScroll: true })
    }
  }, [anchor])

  const startDrag = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0 || (event.target as HTMLElement).closest('button') !== null) return
    const card = cardRef.current
    if (card === null) return
    const rect = card.getBoundingClientRect()
    const dx = event.clientX - rect.left
    const dy = event.clientY - rect.top
    let last: Pos = { x: rect.left, y: rect.top }
    const move = (e: PointerEvent): void => {
      last = clampPos({ x: e.clientX - dx, y: e.clientY - dy }, rect.width, { width: window.innerWidth, height: window.innerHeight }, rect.height)
      setPos(last)
    }
    const stop = (): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', up)
      dragCleanup.current = null
    }
    const up = (): void => {
      stop()
      writePos(last)
    }
    dragCleanup.current?.()
    dragCleanup.current = stop
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', up)
    event.preventDefault()
  }

  const resetPos = (): void => {
    setPos(null)
    writePos(null)
  }

  useEffect(() => {
    let cancelled = false
    setNote('')
    const requestedYmd = !hk && targetDate && /^\d{4}-\d{2}-\d{2}$/.test(targetDate) ? targetDate.replaceAll('-', '') : undefined
    const key = symbol.toUpperCase() + ':' + (requestedYmd ?? chartDate ?? '')
    const force = forceRef.current
    forceRef.current = false
    const hit = force || hk ? undefined : reviewCache.get(key)
    const cached = hit !== undefined && (requestedYmd !== undefined || cacheStillFresh(hit.at)) ? hit : undefined
    if (cached !== undefined) {
      setState(cached.result)
      return () => { cancelled = true }
    }
    let nextUpdate: number | undefined
    let inFlight = false
    const schedule = (forming: boolean): void => {
      if (!forming && hasChart) return
      nextUpdate = window.setTimeout(() => {
        if (document.visibilityState === 'hidden') return
        if (forming || getMarketSessionStatus('hk').isOpen) void load()
        else schedule(false)
      }, 30_000)
    }
    const load = async (): Promise<void> => {
      if (inFlight || cancelled) return
      inFlight = true
      window.clearTimeout(nextUpdate)
      const bars = barsRef.current
      const input = hk ? {
        diagnosis: true as const,
        ...(chartDate ? { chartDate } : {}),
        ...(bars?.length ? { chartSnapshot: { symbol, bars: bars.map(({ openTime, open, high, low, close, volume }) =>
          ({ date: marketLocalDay('Asia/Hong_Kong', openTime), open, high, low, close, volume })) } } : {}),
      } : undefined
      const result = await runZtReview([symbol], undefined, requestedYmd, input)
      inFlight = false
      if (cancelled) return
      setState(result)
      if (hk) {
        schedule(!!result?.available && result.dailyBar?.state === 'forming')
      } else if (result?.available && hasDiagnosis(result.items[0]) && result.dailyBar?.state !== 'forming') {
        reviewCache.set(key, { result, at: Date.now() })
      } else {
        reviewCache.delete(key)
      }
    }
    setState('loading')
    void load()
    const resume = (): void => { if (document.visibilityState === 'visible') void load() }
    if (hk) document.addEventListener('visibilitychange', resume)
    return () => {
      cancelled = true
      window.clearTimeout(nextUpdate)
      document.removeEventListener('visibilitychange', resume)
    }
  }, [symbol, hk, chartDate, targetDate, hasChart, round])


  const raw = state !== 'loading' && state !== null && state.available ? state.items[0] : undefined
  const item = raw === undefined ? undefined : { ...raw, name: raw.name && raw.name !== raw.code ? raw.name : (name || raw.code) }
  const dailyBar: ZtDailyBar | undefined = state && state !== 'loading' && state.available ? state.dailyBar : undefined
  const forming = dailyBar?.state === 'forming'
  const contextAmv = state !== 'loading' && state !== null && state.available ? state.amv : null
  const amv = !hk && contextAmv?.date && isoDate(item?.view.as_of) === isoDate(contextAmv.date) ? contextAmv : null

  const copy = async (): Promise<void> => {
    if (item === undefined) return
    const text = diagnosisPrompt(t, item, amv, forming)
    try {
      await navigator.clipboard.writeText(text)
      setNote(t('zt.copied'))
    } catch {
      setNote(legacyCopy(text) ? t('zt.copied') : t('zt.copyFailed'))
    }
  }

  const view = item?.view
  const previousSells = view ? earlierSells(view) : []
  const rule = view ? holdingCondition(t, view) : ''
  const targetMode = !hk && !!targetDate && /^\d{4}-\d{2}-\d{2}$/.test(targetDate)
  const historical = !targetMode && !!view?.as_of && !!chartDate && isoDate(view.as_of) < isoDate(chartDate)
  const usable = hasDiagnosis(item)
  const amvBull = amv?.state?.toUpperCase() === 'BULL'

  return createPortal(
    <section
      ref={cardRef}
      className={`${ui.card} ${ui.floating}`}
      style={pos === null ? undefined : { left: pos.x, top: pos.y, right: 'auto' }}
      data-dshtrading-zt-card=""
      role="dialog"
      tabIndex={-1}
      onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); onClose() } }}
      aria-label={t('zt.diagnose')}
    >
      <div className={ui.floatHead} title={t('zt.dragHint')} onPointerDown={startDrag} onDoubleClick={resetPos}>
        <span>{t('zt.diagnose')}</span>
        {hk ? <span className={`${ui.tag} ${ui.tagWarn}`}>{t('zt.hkTag')}</span> : null}
        <span className={ui.spacer} />
        <button type="button" className={ui.iconBtn} aria-label={t('flash.close')} title={t('flash.close')} onClick={onClose}>×</button>
      </div>

      {state === 'loading' ? <div className={ui.empty}>{t('zt.loading')}</div> : null}
      {state === null || (state !== 'loading' && state.available && item === undefined) ? <div className={ui.note}>{t('zt.failed')}</div> : null}
      {state !== 'loading' && state !== null && !state.available ? <div className={ui.note}>{t('zt.unavailable', { reason: state.reason })}</div> : null}

      {item && !usable ? <div className={ui.note}>{view?.error || item.reason}</div> : null}
      {item !== undefined && view !== undefined && usable ? (
        <>
          <StockHead name={item.name} code={item.code} close={view.close} pctChg={view.pct_chg} priceNote={dailyBar
            ? t(forming ? 'zt.formingNote' : 'zt.closeOf', { date: dailyBar.date.slice(5) })
            : closeNote(t, view.as_of)} />
          <div className={ui.tags}>
            {item.kept
              ? <span className={`${ui.tag} ${ui.tagBuy}`}>{t('zt.kept')}</span>
              : <span className={`${ui.tag} ${ui.tagSell}`}>{t('zt.verdictDropped', { reason: item.reason })}</span>}
            {amv?.state ? (
              <span className={`${ui.tag} ${amvBull ? ui.tagBuy : ui.tagSell}`}>
                {t('zt.amvChip', { state: amvBull ? t('amv.bull') : t('amv.bear'), days: amv.days_in_state ?? '—' })}
              </span>
            ) : null}
            {amv?.macd_phase && amv.macd_phase_code !== 'INSUFFICIENT' ? (
              <span className={`${ui.tag} ${amv.macd_phase_code === 'BULL_SECOND_CROSS' ? ui.tagBuy : amv.macd_phase_code === 'BELOW_ZERO_BEAR' ? ui.tagSell : ui.tagWarn}`}>
                {`MACD:${amv.macd_phase}` /* i18n-allow */}
              </span>
            ) : null}
            {view.ma240_pressure ? (
              <span className={`${ui.tag} ${ui.tagWarn}`}>{`⚠ 年线压制` /* i18n-allow */}</span>
            ) : null}
            {(!hk && (view.b2_disabled_reason || amv?.state?.toUpperCase() === 'BEAR')) ? (
              <span className={`${ui.tag} ${ui.tagSell}`}>{`空头禁B2` /* i18n-allow */}</span>
            ) : null}
          </div>
          {targetMode ? <div className={ui.note}>{t('zt.historicalTarget', { date: isoDate(view.as_of || targetDate) })}</div> : null}
          {historical ? <div className={ui.note}>{t('zt.historicalView', { date: isoDate(chartDate) })}</div> : null}
          {item.kept && item.reasons.length > 0 ? (
            <div className={ui.tags}>{item.reasons.map(reason => <span key={reason} className={reasonTagClass(reason)}>{reason}</span>)}</div>
          ) : null}
          <Bricks view={view} />
          <div className={ui.rows}>
            <div className={ui.row}>
              <span className={ui.k}>{t('zt.label.b1')}</span>
              <span className={view.b1_today ? ui.v : `${ui.v} ${ui.muted}`}>{b1Text(t, view, forming)}</span>
            </div>
            {view.add_verdict ? (
              <div className={ui.row}><span className={ui.k}>{t('zt.label.add')}</span><span className={ui.v}><span className={`${ui.tag} ${ui.tagBuy}`}>{view.add_verdict}</span></span></div>
            ) : null}
            <div className={ui.row}>
              <span className={ui.k}>{t(forming ? 'zt.formingSells' : 'zt.signalSession')}</span>
              <span className={`${ui.v} ${ui.tags}`}>
                {view.sells_today?.length ? view.sells_today.map(sell => <span key={sell} className={`${ui.tag} ${ui.tagSell}`}>{sell}</span>) : <span className={ui.muted}>{view.sells_today === undefined ? '—' : t('zt.none')}</span>}
              </span>
            </div>
            {previousSells.length > 0 ? <div className={ui.row}><span className={ui.k}>{t('zt.sellHistory')}</span><span className={ui.v}>{previousSells.join(' · ')}</span></div> : null}
            <div className={ui.row}><span className={ui.k}>{t('zt.label.line')}</span>
              <span className={ui.priceLines}>{priceLines(t, view, forming).map(line => <span key={line}>{line}</span>)}</span>
            </div>
            <div className={ui.row}><span className={ui.k}>BOLL</span><span className={`${ui.v} ${ui.muted}`}>{t('zt.bollValue', { day: dash(view.boll_day), week: dash(view.boll_week) })}</span></div>
            {rule ? (
              <div className={ui.row}><span className={ui.k}>{t('zt.holdingRule')}</span><span className={ui.v}>{rule}</span></div>
            ) : null}
            {view.macd_veto ? (
              <div className={ui.row}><span className={ui.k}>MACD</span><span className={ui.v}><span className={`${ui.tag} ${ui.tagSell}`}>{t('zt.macdVeto')}</span></span></div>
            ) : null}
            {view.ma240_pressure ? (
              <div className={ui.row}><span className={ui.k}>{'年线压力' /* i18n-allow */}</span><span className={ui.v}><span className={`${ui.tag} ${ui.tagWarn}`}>⚠ {view.ma240_pressure}</span></span></div>
            ) : (view.ma240 !== undefined && view.ma240 > 0 && view.ma240_dist_pct !== undefined && view.ma240_dist_pct !== null) ? (
              <div className={ui.row}><span className={ui.k}>{'年线MA240' /* i18n-allow */}</span><span className={`${ui.v} ${ui.muted}`}>{`${Number(view.ma240.toFixed(3))}（${view.ma240_dist_pct >= 0 ? '+' : ''}${view.ma240_dist_pct.toFixed(1)}%）` /* i18n-allow */}</span></div>
            ) : null}
            {(!hk && (view.b2_disabled_reason || amv?.state?.toUpperCase() === 'BEAR')) ? (
              <div className={ui.row}><span className={ui.k}>{'空头纪律' /* i18n-allow */}</span><span className={ui.v}>{view.b2_disabled_reason || '0AMV空头区间，按纪律禁用B2（仅防守或极小仓低吸）' /* i18n-allow */}</span></div>
            ) : null}
            {view.dual_stop?.structure_stop !== undefined ? (
              <div className={ui.row}><span className={ui.k}>{'双硬止损' /* i18n-allow */}</span><span className={`${ui.v} ${ui.muted}`}>{`结构 ${view.dual_stop.structure_stop.toFixed(2)} · -7% ${view.dual_stop.hard_stop_half !== undefined ? view.dual_stop.hard_stop_half.toFixed(2) : '—'} · -9.5% ${view.dual_stop.hard_stop_clear !== undefined ? view.dual_stop.hard_stop_clear.toFixed(2) : '—'}` /* i18n-allow */}</span></div>
            ) : null}
            {view.kelly_sizing?.summary ? (
              <div className={ui.row}><span className={ui.k}>{'仓位上限' /* i18n-allow */}</span><span className={`${ui.v} ${ui.muted}`}>{view.kelly_sizing.summary}</span></div>
            ) : null}
          </div>
        </>
      ) : null}

      <div className={ui.actions}>
        <button type="button" className={ui.btnPrimary} disabled={!usable} onClick={() => { void copy() }}>{t('zt.copy')}</button>
        <button type="button" className={ui.btn} disabled={state === 'loading'} onClick={() => { forceRef.current = true; setRound(value => value + 1) }}>{t('zt.refresh')}</button>
      </div>
      {note !== '' ? <div className={ui.lead}>{note}</div> : null}
    </section>, document.body
  )
}

/** 数据新鲜度一行的文字：本地日线到哪天、之后是否来自行情接口。 */
export function freshnessText(t: ZtTranslate, localThrough: string | null, lastBarDate: string | null): string {
  if (localThrough === null) return t('fresh.noLocal')
  return lastBarDate !== null && lastBarDate > localThrough ? t('fresh.tail', { date: localThrough }) : t('fresh.local', { date: localThrough })
}

export interface DataFreshnessProps {
  t: ZtTranslate
  symbol: string
  /** 图上最后一根日线的日期（YYYY-MM-DD）；还没取到 = null。 */
  lastBarDate: string | null
}

/** 图表下方的数据新鲜度：换标的时重取，之后每 5 分钟刷新（活跃市值晚上才更新）。 */
export function DataFreshness({ t, symbol, lastBarDate }: DataFreshnessProps) {
  const [status, setStatus] = useState<ClientDataStatus | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    const load = (): void => {
      void fetchDataStatus(symbol, controller.signal).then((next) => { if (!controller.signal.aborted && next !== null) setStatus(next) })
    }
    setStatus(null)
    load()
    const timer = setInterval(load, 5 * 60_000)
    return () => {
      controller.abort()
      clearInterval(timer)
    }
  }, [symbol])

  if (status === null) return null
  const parts = [freshnessText(t, status.localThrough, lastBarDate)]
  if (status.amvThrough !== null) parts.push(t('fresh.amv', { date: status.amvThrough }))
  const text = parts.join(' · ')
  // 2026-11-05：外层只留更新时间，数据来源收进这个小图标（悬停 / 读屏看全文）
  return (
    <span role="status" className={ui.freshnessIcon} title={text} aria-label={text} data-dshtrading-freshness="">
      <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" strokeWidth="1.3" />
        <rect x="7.3" y="7" width="1.4" height="4.6" rx="0.5" fill="currentColor" />
        <circle cx="8" cy="4.9" r="0.9" fill="currentColor" />
      </svg>
    </span>
  )
}
