import { Fragment, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'
import { REPLAY_FORMULAS, type DividendReplay, type DividendReplayResult, type FormulaReplay, type FormulaReplayResult,
  type ReplayExecution, type ReplayFormula, type ReplayHorizon, type ReplaySignal } from '@dshtrading/api'
import { fetchDividendReplay, fetchFormulaReplay } from './api.ts'
import type { ReportTranslate } from './ReportPanel.tsx'
import { ReportHint } from './ReportHint.tsx'
import { replayChartFocus, type ReplayChartFocus, type ReplayChartTarget } from './replay-chart-focus.ts'
import { pct, signClass } from './ZtUi.tsx'
import shared from './tdx-screener-panel.module.css'
import ui from './zt-ui.module.css'
import styles from './report-replay.module.css'

type ReplayProps = { t: ReportTranslate; onStock(signal: ReplaySignal, target: ReplayChartTarget): void; refreshRound?: number | undefined }
type ReplayTableProps = ReplayProps & { active: ReplayChartFocus | null }
type ReplayRow = { signal: ReplaySignal; value: number | null; execution?: ReplayExecution | undefined }
type Outcome = ReplayRow & { value: number }
type Contribution = { key: string; label: string; trades: Outcome[]; trade: number; day: number }
type Weight = 'trade' | 'day'
type ReturnMode = 'original' | 'net'

const EXECUTION_LABELS = {
  filled: 'replay.filled',
  delayed: 'replay.delayed',
  buyRejected: 'replay.buyRejected',
  exitBlocked: 'replay.exitBlocked',
  pending: 'replay.awaitingExit',
  quoteMissing: 'replay.quoteMissing',
} as const

function matchedAge(days: number | null, filter: string): boolean {
  if (days === null) return filter === ''
  if (filter === 'below') return days === 0
  if (filter === 'early') return days >= 1 && days <= 5
  if (filter === 'middle') return days >= 6 && days <= 10
  if (filter === 'late') return days > 10
  return true
}

function contributions(
  trades: Outcome[], keyFor: (signal: ReplaySignal) => string,
  labelFor: (signal: ReplaySignal) => string, counts: Map<string, number>,
): Contribution[] {
  const groups = new Map<string, Contribution>()
  for (const row of trades) {
    const key = keyFor(row.signal)
    let group = groups.get(key)
    if (group === undefined) {
      group = { key, label: labelFor(row.signal), trades: [], trade: 0, day: 0 }
      groups.set(key, group)
    }
    group.trades.push(row)
    group.trade += row.value / trades.length
    group.day += row.value / ((counts.get(row.signal.date) ?? 1) * counts.size)
  }
  return [...groups.values()]
}

function ExecutionDetails({ t, execution, original }: { t: ReportTranslate; execution: ReplayExecution; original: number | null }) {
  const { status, reason, quantity, exitQuantity, plannedExit, entry, exit, dividend, dividendTax, netReturn } = execution
  const fillText = (side: ReplayExecution['entry']) => side ? `${side.date} · ¥${side.price.toFixed(4)}` : '—'
  const money = (value: number | null | undefined) => value == null ? '—' : `¥${value.toFixed(2)}`
  return (
    <div className={styles.execution}>
      <div className={styles.executionStatus}>{t(EXECUTION_LABELS[status])}{quantity ? <span>{t('replay.quantity', { quantity })}</span> : null}</div>
      <dl>
        <dt>{t('replay.entryFill')}</dt><dd>{fillText(entry)}</dd>
        <dt>{t('replay.entryFees')}</dt><dd>{money(entry?.fees)}</dd>
        <dt>{t('replay.exitFill')}</dt><dd>{fillText(exit)}</dd>
        {exitQuantity !== undefined ? <><dt>{t('replay.exitQuantity')}</dt><dd>{exitQuantity}</dd></> : null}
        <dt>{t('replay.exitFees')}</dt><dd>{money(exit?.fees)}</dd>
        {plannedExit && plannedExit !== exit?.date ? <><dt>{t('replay.plannedExit')}</dt><dd>{plannedExit}</dd></> : null}
        {!!dividend && <><dt>{t('replay.dividend')}</dt><dd>{money(dividend)}</dd><dt>{t('replay.dividendTax')}</dt><dd>{money(dividendTax)}</dd></>}
        <dt>{t('replay.originalReturn')}</dt><dd className={signClass(original)}>{pct(original)}</dd>
        <dt>{t('replay.netReturn')}</dt><dd className={signClass(netReturn)}>{pct(netReturn)}</dd>
      </dl>
      {reason ? <div className={styles.executionReason}>{reason}</div> : null}
      {!reason && status === 'pending' ? <div className={styles.executionReason}>{t('replay.awaitingExitReason')}</div> : null}
    </div>
  )
}

function TradeTable({ t, onStock, active, rows, horizon }: ReplayTableProps & { rows: ReplayRow[]; horizon: ReplayHorizon }) {
  const [expanded, setExpanded] = useState<string | null>(null)
  return (
    <div className={styles.tableScroll}>
      <table className={ui.table}>
        <thead><tr>
          <th>{t('replay.signalDate')}</th><th>{t('replay.stock')}</th>
          <th>{t('replay.crossDate')}</th><th>{t('replay.daysAbove')}</th><th>{t('replay.return')}</th>
        </tr></thead>
        <tbody>
          {rows.map(({ signal, value, execution }) => {
            const key = `${signal.date}/${signal.code}`
            const selected = active?.signal.date === signal.date && active.signal.code === signal.code
            const archive = 'reportStatus' in signal ? signal as FormulaReplay['signals'][number] : null
            const signalHint = t('replay.focusSignal', { date: signal.date })
            const crossHint = signal.crossDate ? t('replay.focusCross', { date: signal.crossDate }) : undefined
            return (
            <Fragment key={key}>
            <tr data-selected={selected || undefined}>
              <td><button type="button" className={styles.dateLink} title={signalHint} aria-label={signalHint} aria-pressed={selected && active.target === 'signal'} onClick={() => onStock(signal, 'signal')}>{signal.date}</button></td>
              <td><button type="button" className={styles.stock} title={signalHint} onClick={() => onStock(signal, 'signal')}>{signal.name}</button>
                {archive?.reportStatus && <small className={styles.reportStatus} title={archive.reportReason || undefined}>
                  {t(archive.reportStatus === 'kept' ? 'replay.reportKept' : 'replay.reportDropped')}
                </small>}</td>
              <td>{signal.crossDate ? <button type="button" className={styles.dateLink} title={crossHint} aria-label={crossHint} aria-pressed={selected && active.target === 'cross'} onClick={() => onStock(signal, 'cross')}>{signal.crossDate}</button> : '—'}</td><td>{signal.daysAbove ?? '—'}</td>
              <td className={signClass(value)}>{execution ? (
                <button type="button" className={styles.fillButton} aria-expanded={expanded === key}
                  aria-label={t('replay.executionDetails', { name: signal.name, date: signal.date })}
                  onClick={() => setExpanded(current => current === key ? null : key)}>
                  {value === null ? t(EXECUTION_LABELS[execution.status]) : pct(value)} <span aria-hidden="true">{expanded === key ? '▾' : '▸'}</span>
                </button>
              ) : pct(value)}</td>
            </tr>
            {execution && expanded === key ? <tr><td colSpan={5}>
              <ExecutionDetails t={t} execution={execution} original={signal.returns[horizon]} />
            </td></tr> : null}
            </Fragment>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

function ReplayDisclosure({ label, className, defaultOpen = false, children }: {
  label: ReactNode; className: string | undefined; defaultOpen?: boolean; children: () => ReactNode
}) {
  const [open, setOpen] = useState(defaultOpen)
  return <details className={className} open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className={styles.disclosure}>{label}</summary>
    {open ? children() : null}
  </details>
}

const PAGE_SIZE = 35

function PagedTrades({ rows, ...props }: ReplayTableProps & { horizon: ReplayHorizon; rows: ReplayRow[] }) {
  const [requestedPage, setPage] = useState(0)
  const page = Math.min(requestedPage, Math.max(0, Math.ceil(rows.length / PAGE_SIZE) - 1))
  const from = page * PAGE_SIZE
  const to = Math.min(from + PAGE_SIZE, rows.length)
  return <>
    <TradeTable {...props} rows={rows.slice(from, to)} />
    {rows.length > PAGE_SIZE && <div className={styles.pages}>
      <span>{props.t('replay.pageRange', { from: from + 1, to, total: rows.length })}</span>
      <button type="button" className={shared.segBtn} disabled={page === 0} onClick={() => setPage(page - 1)}>{props.t('replay.previousPage')}</button>
      <button type="button" className={shared.segBtn} disabled={to === rows.length} onClick={() => setPage(page + 1)}>{props.t('replay.nextPage')}</button>
    </div>}
  </>
}

function ContributionList({ t, onStock, active, label, groups, weight, horizon }: ReplayTableProps & {
  label: string; groups: Contribution[]; weight: Weight; horizon: ReplayHorizon
}) {
  const ranked = [...groups].sort((a, b) => b[weight] - a[weight] || a.key.localeCompare(b.key))
  return (
    <ReplayDisclosure className={ui.card} label={<>{label} <span className={ui.count}>{groups.length}</span></>}>{() => <>
      <div className={styles.contributionHeader}>
        <span>{t('replay.signals')}</span><span>{t('replay.tradeWeight')}</span><span>{t('replay.dayWeight')}</span>
      </div>
      {ranked.map(group => (
        <ReplayDisclosure className={styles.contribution} key={group.key} label={
            <span className={styles.groupRow}>
              <span>{group.label}</span><span>{group.trades.length}</span>
              <span className={signClass(group.trade)}>{pct(group.trade).slice(0, -1)}</span>
              <span className={signClass(group.day)}>{pct(group.day).slice(0, -1)}</span>
            </span>
          }>{() => <PagedTrades t={t} onStock={onStock} active={active} rows={group.trades} horizon={horizon} key={horizon} />}</ReplayDisclosure>
      ))}
    </>}</ReplayDisclosure>
  )
}

export function ReplayView({ t, onStock, replay, formula = REPLAY_FORMULAS[0] }: ReplayProps & {
  replay: DividendReplay | FormulaReplay; formula?: ReplayFormula | undefined
}) {
  const [industry, setIndustry] = useState('')
  const [age, setAge] = useState('')
  const [horizon, setHorizon] = useState<ReplayHorizon>(2)
  const [weight, setWeight] = useState<Weight>('trade')
  const [mode, setMode] = useState<ReturnMode>('original')
  const [date, setDate] = useState('')
  const [reportOnly, setReportOnly] = useState(false)
  const formulaReplay = 'checks' in replay ? replay : undefined
  const simulation = 'simulation' in replay ? replay.simulation : undefined
  const terms = simulation?.available ? simulation.terms : null
  const net = terms !== null && mode === 'net'
  const active = useSyncExternalStore(replayChartFocus.subscribe, replayChartFocus.getSnapshot)
  const source = useMemo(() => formulaReplay
    ? formulaReplay.signals.filter(row => row.formulas.includes(formula) && (!reportOnly || row.reportStatus === 'kept')).reverse()
    : replay.signals, [formula, formulaReplay, replay, reportOnly])
  const industries = useMemo(() => formulaReplay
    ? [...new Set(formulaReplay.signals.map(row => row.industry).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'zh-CN'))
    : [], [formulaReplay])
  const matching = useMemo(() => source.filter(row => (!industry || row.industry === industry) && matchedAge(row.daysAbove, age)),
    [source, industry, age])
  const dailyCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const signal of matching) counts.set(signal.date, (counts.get(signal.date) ?? 0) + 1)
    return counts
  }, [matching])
  const filtered = date ? matching.filter(row => row.date === date) : matching
  const rows: ReplayRow[] = filtered.map(signal => {
    const execution = terms ? signal.executions?.[horizon] : undefined
    return { signal, execution, value: net ? execution?.netReturn ?? null : signal.returns[horizon] }
  })
  const trades = rows.filter((row): row is Outcome => row.value !== null)
  const counts = new Map<string, number>()
  for (const { signal } of trades) counts.set(signal.date, (counts.get(signal.date) ?? 0) + 1)
  const stocks = contributions(trades, s => s.code, s => `${s.name} ${s.code}`, counts)
  const dates = contributions(trades, s => s.date, s => s.date, counts)
  const tradeMean = trades.length ? dates.reduce((sum, row) => sum + row.trade, 0) : null
  const dayMean = trades.length ? dates.reduce((sum, row) => sum + row.day, 0) : null
  const check = formulaReplay?.checks[formula]

  return (
    <>
      <div className={`${styles.intro} ${ui.hintAnchor}`}>
        {!formulaReplay && <h3 className={ui.sectionTitle}>{t('replay.title')} <ReportHint label={t('replay.title')} text={t('replay.method', { horizon })} /></h3>}
        <p className={ui.lead}>{t('replay.period', { start: replay.sessions[0], end: replay.sessions.at(-1), days: replay.sessions.length, stocks: replay.universeSize })}</p>
        {check && <div className={styles.audit}>
          <span>{check.kind === 'unavailable' ? t('replay.nativeUnavailable') : check.kind === 'latestNative'
            ? t('replay.nativeLatest', { date: check.date }) : t('replay.nativeFull', { count: check.localOnly + check.nativeOnly })}</span>
          <ReportHint label={t('replay.nativeCheck')} text={[
            t('replay.formulaMethod', { horizon }),
            check.kind === 'unavailable' ? t('replay.nativeUnavailableHint') :
              t('replay.nativeCounts', { ...check }),
            check.kind === 'latestNative' ? t('replay.nativeTurnover') :
              check.kind === 'fullNative' ? t('replay.nativeMarketCap') : '',
          ].filter(Boolean).join(' ')} />
        </div>}
      </div>
      {formulaReplay?.dailyArchiveNotice && (
        <div className={ui.note} role="status">
          {t(formulaReplay.dailyArchiveNotice === 'mismatch' ? 'replay.dailyArchiveMismatch' : 'replay.dailyArchiveInvalid')}
        </div>
      )}
      {formulaReplay?.importedThrough && <div className={styles.archive}>
        <label><input type="checkbox" checked={reportOnly} onChange={e => { setReportOnly(e.target.checked); setDate('') }} />
          {t('replay.reportOnly')}</label>
        <span title={t('replay.quoteThrough', { date: formulaReplay.quoteThrough })}>{t('replay.importedThrough', { date: formulaReplay.importedThrough })}</span>
      </div>}
      <div className={styles.filters}>
        <label>{t('replay.industry')}
          <select className={shared.select} value={industry} onChange={e => setIndustry(e.target.value)}>
            <option value="">{t('replay.all')}</option>
            {formulaReplay ? industries.map(name => <option key={name} value={name}>{name}</option>) : <>
              <option value="power">{t('replay.power')}</option><option value="bank">{t('replay.bank')}</option>
              <option value="insurance">{t('replay.insurance')}</option>
            </>}
          </select>
        </label>
        <label>{t('replay.age')}
          <select className={shared.select} value={age} onChange={e => setAge(e.target.value)}>
            <option value="">{t('replay.all')}</option><option value="early">{t('replay.ageEarly')}</option>
            <option value="middle">{t('replay.ageMiddle')}</option><option value="late">{t('replay.ageLate')}</option>
            {formulaReplay && <option value="below">{t('replay.ageBelow')}</option>}
          </select>
        </label>
        <label>{t('replay.exit')}
          <select className={shared.select} value={horizon} onChange={e => setHorizon(e.target.value === '3' ? 3 : 2)}>
            <option value="2">T+2</option><option value="3">T+3</option>
          </select>
        </label>
        {formulaReplay && <label className={styles.signalDay}>{t('replay.signalDate')}
          <select className={shared.select} value={date} onChange={e => setDate(e.target.value)}>
            <option value="">{t('replay.allDays')}</option>
            {[...replay.sessions].reverse().filter(day => !reportOnly || day > replay.sessions[249]!).map(day => <option key={day} value={day}>
              {t('replay.sessionOption', { day, count: dailyCounts.get(day) ?? 0 })}
            </option>)}
          </select>
        </label>}
      </div>
      {terms ? (
        <div className={`${styles.mode} ${ui.hintAnchor}`}>
          <div className={shared.seg} role="group" aria-label={t('replay.returnMode')}>
            <button type="button" className={shared.segBtn} aria-pressed={!net} onClick={() => setMode('original')}>{t('replay.originalReturn')}</button>
            <button type="button" className={shared.segBtn} aria-pressed={net} onClick={() => setMode('net')}>{t('replay.netReturn')}</button>
          </div>
          <ReportHint label={t('replay.simulationInfo')} text={t('replay.simulationTerms', { ...terms })} />
        </div>
      ) : simulation ? <div className={ui.note}>{t('replay.simulationUnavailable')}</div> : null}
      <div className={ui.card} data-replay-summary="">
        <div className={styles.stats}>
          <div><div className={ui.statLabel}>{t('replay.tradeWeight')}</div>
            <div className={`${ui.statValue} ${signClass(tradeMean)}`}>{pct(tradeMean)}</div></div>
          <div><div className={ui.statLabel}>{t('replay.dayWeight')}</div>
            <div className={`${ui.statValue} ${signClass(dayMean)}`}>{pct(dayMean)}</div></div>
        </div>
        <div className={`${ui.statHint} ${ui.hintAnchor}`}>{t('replay.counts', { total: filtered.length, ready: trades.length, days: counts.size })}
          {filtered.length > trades.length ? <ReportHint label={t('replay.pending', { count: filtered.length - trades.length })} text={t('replay.pending', { count: filtered.length - trades.length })} /> : null}
        </div>
      </div>
      {rows.length > 0 && formulaReplay && (
        <ReplayDisclosure className={ui.card} label={t('replay.trades')} defaultOpen>
          {() => <PagedTrades t={t} onStock={onStock} active={active} rows={rows} horizon={horizon}
            key={JSON.stringify([formula, industry, age, date, horizon, reportOnly])} />}
        </ReplayDisclosure>
      )}
      {trades.length === 0 ? (formulaReplay && filtered.length ? null :
        <div className={ui.empty}>{t(filtered.length ? 'replay.noSettled' : 'replay.noMatches')}</div>) : (
        <>
          <div className={`${styles.sort} ${ui.hintAnchor}`}>
            <label className={shared.field}><span className={shared.label}>{t('replay.sort')}</span>
              <select className={shared.select} value={weight} onChange={e => setWeight(e.target.value === 'day' ? 'day' : 'trade')}>
                <option value="trade">{t('replay.tradeWeight')}</option><option value="day">{t('replay.dayWeight')}</option>
              </select>
            </label>
            <ReportHint label={t('replay.sort')} text={t('replay.contributionHint')} />
          </div>
          <ContributionList t={t} onStock={onStock} active={active} label={t('replay.byStock')} groups={stocks} weight={weight} horizon={horizon} />
          <ContributionList t={t} onStock={onStock} active={active} label={t('replay.byDate')} groups={dates} weight={weight} horizon={horizon} />
        </>
      )}
      {rows.length > 0 && !formulaReplay ? (
        <ReplayDisclosure className={ui.card} label={t('replay.trades')}>
          {() => <TradeTable t={t} onStock={onStock} active={active} rows={rows} horizon={horizon} />}
        </ReplayDisclosure>
      ) : null}
    </>
  )
}

function ReplayData({ t, onStock, dataset, formula, refreshRound = 0 }: ReplayProps & {
  dataset: 'dividend' | 'formulas'; formula?: ReplayFormula | undefined
}) {
  const [result, setResult] = useState<DividendReplayResult | FormulaReplayResult | null | undefined>(undefined)
  useEffect(() => {
    const controller = new AbortController()
    const load = dataset === 'formulas' ? fetchFormulaReplay : fetchDividendReplay
    void load(controller.signal).then(value => {
      if (!controller.signal.aborted) setResult(value)
    })
    return () => controller.abort()
  }, [dataset, refreshRound])
  if (result === undefined) return <div className={ui.empty}>{t('replay.loading')}</div>
  if (result === null) return <div className={ui.note}>{t('report.error')}</div>
  if (!result.available) return <div className={ui.note}>{t(result.reason === 'missing' ? 'replay.missing' : 'replay.invalid')}</div>
  return <ReplayView t={t} onStock={onStock} replay={result.replay} formula={formula} />
}

export function ReportReplay({ t, onStock, refreshRound }: ReplayProps) {
  const [scope, setScope] = useState<'dividend' | ReplayFormula>('dividend')
  const dataset = scope === 'dividend' ? 'dividend' : 'formulas'
  return <>
    <div className={`${shared.seg} ${styles.scopes}`} role="group" aria-label={t('replay.dataset')}>
      <button className={shared.segBtn} type="button" aria-pressed={scope === 'dividend'} onClick={() => setScope('dividend')}>{t('replay.scopeDividend')}</button>
      {REPLAY_FORMULAS.map(name => <button key={name} className={shared.segBtn} type="button"
        aria-pressed={scope === name} onClick={() => setScope(name)}>{name}</button>)}
    </div>
    <ReplayData key={dataset} dataset={dataset} formula={scope === 'dividend' ? undefined : scope} refreshRound={refreshRound} t={t} onStock={onStock} />
  </>
}
