import { readFile, readdir, stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { REPLAY_FORMULAS, type DividendReplay, type DividendReplayResult, type FormulaReplay,
  type FormulaReplayResult, type FormulaReplaySignal, type GoldObservation, type ReplayExecution, type ReplayFill, type ReplayHorizon,
  type ReplaySimulationTerms } from '@dshtrading/api'
import { dshHomeDir } from '@dshtrading/dsh-home'
import { amvCalendarFile, reportDir } from './local-data-config.ts'
import { readReportPicksState } from './report-picks.ts'

/**
 * zettaranc 每日报告（2026-11-04）：工作台「报告」页签读技能写的 `<reportDir>/data/YYYY-MM-DD.json`。
 *
 * 报告目录写在 DSH home 的 local-data.json（reportDir），环境变量 DSH_TRADING_REPORT_DIR 可覆盖；
 * 没配置时页签提示「未配置」。只读，日期参数只接受 YYYY-MM-DD，不接受任何路径。
 */

export type ReportDaysWire =
  | { available: true; days: string[]; lastPublished?: string }
  | { available: false; reason: string }

export type ReportDayWire =
  | { available: true; date: string; report: Record<string, unknown>; goldObservation?: GoldObservation; goldObservationNotice?: 'invalid' }
  | { available: false; reason: string }

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/
/** 单份报告 JSON 的上限（正常几十 KB）。 */
const MAX_BYTES = 5 * 1024 * 1024
const MAX_FORMULA_LEDGER_BYTES = 32 * 1024 * 1024

function dataDir(): string | undefined {
  const dir = reportDir()
  return dir === undefined ? undefined : path.join(dir, 'data')
}

/** 已有报告的日期，最新在前。 */
export async function listReportDays(): Promise<ReportDaysWire> {
  const dir = dataDir()
  if (dir === undefined) return { available: false, reason: 'report directory is not configured (local-data.json reportDir)' }
  try {
    const names = await readdir(dir)
    const days = names
      .filter(name => name.endsWith('.json') && DAY_RE.test(name.slice(0, -5)))
      .map(name => name.slice(0, -5))
      .sort()
      .reverse()
    const { appliedDate: lastPublished } = await readReportPicksState(path.join(dshHomeDir(), 'report-picks-state.json'))
    return { available: true, days, ...(lastPublished ? { lastPublished } : {}) }
  } catch (error) {
    return { available: false, reason: `cannot read ${dir}: ${error instanceof Error ? error.message : String(error)}` }
  }
}

/** 一天的报告数据。日期格式不对抛 `invalid date`（桥转 400）。 */
export async function readReportDay(date: string): Promise<ReportDayWire> {
  if (!DAY_RE.test(date)) throw new Error(`invalid date: ${JSON.stringify(date)}`)
  const dir = dataDir()
  if (dir === undefined) return { available: false, reason: 'report directory is not configured (local-data.json reportDir)' }
  const file = path.join(dir, `${date}.json`)
  try {
    if ((await stat(file)).size > MAX_BYTES) return { available: false, reason: `report too large: ${file}` }
    const report = JSON.parse(await readFile(file, 'utf8')) as unknown
    if (typeof report !== 'object' || report === null || Array.isArray(report)) return { available: false, reason: `not a report: ${file}` }
    const gold = await readGoldObservation(path.dirname(dir))
    return {
      available: true,
      date,
      report: report as Record<string, unknown>,
      ...(gold.observation ? { goldObservation: gold.observation } : {}),
      ...(gold.notice ? { goldObservationNotice: gold.notice } : {}),
    }
  } catch (error) {
    return { available: false, reason: `cannot read ${file}: ${error instanceof Error ? error.message : String(error)}` }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isDay(value: unknown): value is string {
  if (typeof value !== 'string' || !DAY_RE.test(value)) return false
  const parsed = new Date(value)
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

function isReturn(value: unknown): boolean {
  return value === null || (typeof value === 'number' && Number.isFinite(value))
}

function nonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function isDividendReplay(value: unknown): value is DividendReplay {
  if (!isRecord(value) || value.version !== 1 || value.simulation !== undefined || typeof value.universeSize !== 'number' ||
    !Number.isSafeInteger(value.universeSize) || value.universeSize < 1 ||
    !Array.isArray(value.sessions) || value.sessions.length === 0 || !value.sessions.every(isDay) ||
    !Array.isArray(value.signals)) return false
  const sessions: string[] = value.sessions
  if (!sessions.every((day, i) => i === 0 || sessions[i - 1]! < day)) return false
  const dates = new Set(sessions)
  const keys = new Set<string>()
  return value.signals.every((row: unknown) => {
    if (!isRecord(row) || row.executions !== undefined || !isDay(row.date) || !dates.has(row.date) ||
      !isDay(row.crossDate) || row.crossDate > row.date ||
      typeof row.code !== 'string' || !/^\d{6}$/.test(row.code) ||
      typeof row.name !== 'string' || row.name.trim() === '' ||
      (row.industry !== 'power' && row.industry !== 'bank' && row.industry !== 'insurance') ||
      typeof row.daysAbove !== 'number' || !Number.isSafeInteger(row.daysAbove) || row.daysAbove < 1 ||
      !isRecord(row.returns) || !isReturn(row.returns['2']) || !isReturn(row.returns['3'])) return false
    const key = `${row.date}/${row.code}`
    if (keys.has(key)) return false
    keys.add(key)
    return true
  })
}

function isFill(value: unknown): value is ReplayFill {
  return isRecord(value) && isDay(value.date) && nonNegative(value.price) && value.price > 0 && nonNegative(value.fees)
}

function isSimulationTerms(value: unknown): value is ReplaySimulationTerms {
  return isRecord(value) && value.engine === 'RQAlpha' && typeof value.version === 'string' && value.version.length > 0 &&
    nonNegative(value.budget) && value.budget > 0 && nonNegative(value.slippageBp) &&
    nonNegative(value.commissionBp) && nonNegative(value.minimumCommission)
}

type LegacyGoldObservation = Omit<GoldObservation, 'version'> & { version: 1 }

function isGoldObservation(value: unknown): value is GoldObservation | LegacyGoldObservation {
  if (!isRecord(value) || (value.version !== 1 && value.version !== 2) || value.target !== 20 || !isDay(value.after) ||
    !isDay(value.quoteThrough) || !isSimulationTerms(value.terms) || !Array.isArray(value.days) ||
    value.days.length > 20 || !isRecord(value.metrics)) return false
  const after = value.after
  const metrics = value.metrics
  if (value.days.length === 0 ? value.start !== null : value.start !== value.days[0]?.date) return false
  if (![2, 3].every(h => {
    const row = metrics[h]
    return isRecord(row) && typeof row.days === 'number' && Number.isSafeInteger(row.days) &&
      row.days >= 0 && row.days <= 20 && isReturn(row.top) && isReturn(row.all) && isReturn(row.delta)
  })) return false
  return value.days.every((row: unknown, i: number, rows: unknown[]) => {
    const previous = rows[i - 1]
    if (!isRecord(row) || !isDay(row.date) || row.date <= after ||
      (isRecord(previous) && isDay(previous.date) && previous.date >= row.date) || !isRecord(row.outcomes)) return false
    if (row.state === 'ranked') {
      if (!Array.isArray(row.candidates) || row.candidates.length === 0 || !row.candidates.every((s: unknown) =>
        isRecord(s) && typeof s.code === 'string' && /^\d{6}\.(SH|SZ)$/.test(s.code) &&
        typeof s.name === 'string' && nonNegative(s.amount) && s.amount > 0 &&
        (s.reportStatus === 'kept' || s.reportStatus === 'dropped'))) return false
    } else if (row.state === 'noSignal') {
      if (!Array.isArray(row.candidates) || row.candidates.length !== 0) return false
    } else if ((row.state !== 'noAmounts' && row.state !== 'noReport') || row.candidates !== null) return false
    const outcomes = row.outcomes
    return [2, 3].every(h => {
      const item = outcomes[h]
      return isRecord(item) && isReturn(item.top) && isReturn(item.all) && typeof item.reason === 'string' &&
        (item.topStatus === null || ['filled', 'delayed', 'buyRejected', 'exitBlocked', 'pending', 'quoteMissing'].some(s => s === item.topStatus))
    })
  })
}

type VersionedLedgerRead =
  | { state: 'missing' }
  | { state: 'invalid' }
  | { state: 'ok'; value: Record<string, unknown> }

async function readVersionedLedger(dir: string, name: string, maxBytes: number): Promise<VersionedLedgerRead> {
  for (const suffix of ['-v2', '']) {
    const file = path.join(dir, 'replay', name + suffix + '.json')
    try {
      if ((await stat(file)).size > maxBytes) return { state: 'invalid' }
      const raw: unknown = JSON.parse(await readFile(file, 'utf8'))
      return isRecord(raw) && raw.version === (suffix ? 2 : 1) ? { state: 'ok', value: raw } : { state: 'invalid' }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return { state: 'invalid' }
    }
  }
  return { state: 'missing' }
}

async function readGoldObservation(dir: string): Promise<{ observation?: GoldObservation; notice?: 'invalid' }> {
  try {
    const ledger = await readVersionedLedger(dir, 'gold-top1', MAX_BYTES)
    if (ledger.state === 'missing') return {}
    if (ledger.state === 'invalid' || !isGoldObservation(ledger.value)) return { notice: 'invalid' }
    const value = ledger.value
    if (value.version === 2) return { observation: value }
    // V1 preserves the frozen cohort but has no fill costs for a full-budget return.
    const waiting = { top: null, all: null, topStatus: null, reason: '等待按整笔预算重新结算' }
    const metric = { days: 0, top: null, all: null, delta: null }
    return {
      observation: {
        ...value,
        version: 2,
        days: value.days.map(row => ({ ...row, outcomes: { 2: waiting, 3: waiting } })),
        metrics: { 2: metric, 3: metric },
      },
    }
  } catch {
    return { notice: 'invalid' }
  }
}

function isExecution(
  value: unknown, entryDate: string | undefined, plannedExit: string | undefined, sessions: ReadonlySet<string>,
): value is ReplayExecution {
  if (!isRecord(value) || typeof value.reason !== 'string' || value.plannedExit !== (plannedExit ?? null)) return false
  if (value.entry === null) {
    if (value.quantity !== null) return false
  } else if (!isFill(value.entry) || value.entry.date !== entryDate ||
    typeof value.quantity !== 'number' || !Number.isSafeInteger(value.quantity) || value.quantity <= 0) return false

  if (value.status === 'filled' || value.status === 'delayed') {
    if (!isFill(value.entry) || !isFill(value.exit) || !plannedExit || !sessions.has(value.exit.date) ||
      (value.status === 'filled' ? value.exit.date !== plannedExit : value.exit.date <= plannedExit || !value.reason.trim()) ||
      !nonNegative(value.dividend) || !nonNegative(value.dividendTax) || value.dividendTax > value.dividend ||
      typeof value.quantity !== 'number' || typeof value.netReturn !== 'number' || !Number.isFinite(value.netReturn)) return false
    const exitQuantity = value.exitQuantity ?? value.quantity
    if (typeof exitQuantity !== 'number' || !Number.isSafeInteger(exitQuantity) || exitQuantity <= 0) return false
    const cost = value.entry.price * value.quantity + value.entry.fees
    const proceeds = value.exit.price * exitQuantity - value.exit.fees + value.dividend - value.dividendTax
    return Math.abs(value.netReturn - (proceeds / cost - 1) * 100) < 1e-8
  }

  if (value.exit !== null || value.dividend !== null || value.dividendTax !== null || value.netReturn !== null ||
    value.exitQuantity !== undefined) return false
  if (value.status === 'pending') return plannedExit === undefined
  if (!value.reason.trim()) return false
  if (value.status === 'quoteMissing') return entryDate !== undefined && (value.entry === null || plannedExit !== undefined)
  return (value.status === 'buyRejected' && entryDate !== undefined && value.entry === null) ||
    (value.status === 'exitBlocked' && plannedExit !== undefined && value.entry !== null)
}

/** Legacy ledgers marked missing .day records as rejected entries or delayed exits. */
function verifiedExecution(execution: ReplayExecution): ReplayExecution {
  if (!execution.reason.includes('无日线或停牌')) return execution
  return {
    status: 'quoteMissing', reason: execution.reason, quantity: execution.quantity, entry: execution.entry,
    plannedExit: execution.plannedExit, exit: null, dividend: null, dividendTax: null, netReturn: null,
  }
}

async function withSimulation<T extends DividendReplay | FormulaReplay>(
  dir: string, base: Buffer, replay: T, dataset: 'dividend-b1' | 'formula-250',
): Promise<T> {
  const file = path.join(dir, 'replay', `${dataset}-rqalpha.json`)
  const unavailable: T = { ...replay, simulation: { available: false } }
  try {
    if ((await stat(file)).size > (dataset === 'formula-250' ? MAX_FORMULA_LEDGER_BYTES : MAX_BYTES)) return unavailable
    const raw: unknown = JSON.parse(await readFile(file, 'utf8'))
    const digest = createHash('sha256').update(base).digest('hex')
    if (!isRecord(raw) || raw.version !== 1 || raw.sourceSha256 !== digest || !isSimulationTerms(raw.terms) ||
      !isRecord(raw.outcomes) || Object.keys(raw.outcomes).length !== replay.signals.length) return unavailable
    const dates = new Set(replay.sessions)
    const sessionIndex = new Map(replay.sessions.map((day, index) => [day, index]))
    const signals: Array<T['signals'][number]> = []
    for (const signal of replay.signals) {
      const outcomes = raw.outcomes[`${signal.date}/${signal.code}`]
      const i = sessionIndex.get(signal.date)!
      const entryDate = replay.sessions[i + 1]
      if (!isRecord(outcomes) || !isExecution(outcomes['2'], entryDate, replay.sessions[i + 2], dates) ||
        !isExecution(outcomes['3'], entryDate, replay.sessions[i + 3], dates)) return unavailable
      signals.push({ ...signal, executions: { 2: verifiedExecution(outcomes['2']), 3: verifiedExecution(outcomes['3']) } } as T['signals'][number])
    }
    return { ...replay, signals, simulation: { available: true, terms: raw.terms } }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? replay : unavailable
  }
}

export async function readDividendReplay(): Promise<DividendReplayResult> {
  const dir = reportDir()
  if (dir === undefined) return { available: false, reason: 'missing' }
  const file = path.join(dir, 'replay', 'dividend-b1.json')
  try {
    if ((await stat(file)).size > MAX_BYTES) return { available: false, reason: 'invalid' }
    const base = await readFile(file)
    const replay: unknown = JSON.parse(base.toString('utf8'))
    return isDividendReplay(replay)
      ? { available: true, replay: await withSimulation(dir, base, replay, 'dividend-b1') }
      : { available: false, reason: 'invalid' }
  } catch (error) {
    return { available: false, reason: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'invalid' }
  }
}

function isFormulaReplay(value: unknown): value is FormulaReplay {
  if (!isRecord(value) || value.version !== 1 || !Number.isSafeInteger(value.universeSize) ||
    typeof value.universeSize !== 'number' || value.universeSize < 1 ||
    value.simulation !== undefined || value.importedThrough !== undefined || value.quoteThrough !== undefined ||
    !Array.isArray(value.sessions) || value.sessions.length !== 250 || !value.sessions.every(isDay) ||
    !value.sessions.every((day: string, i: number, all: string[]) => i === 0 || all[i - 1]! < day) ||
    !Array.isArray(value.signals) || !isRecord(value.checks)) return false
  const dates = new Set(value.sessions)
  const checks = value.checks
  if (!REPLAY_FORMULAS.every(name => {
    const check = checks[name]
    return isRecord(check) && (check.kind === 'unavailable' ||
      ((check.kind === 'fullNative' || (check.kind === 'latestNative' && isDay(check.date) && dates.has(check.date))) &&
      typeof check.name === 'string' && check.name.length > 0 &&
      [check.validPairs, check.matchedSignals, check.localOnly, check.nativeOnly]
        .every(count => nonNegative(count) && Number.isSafeInteger(count))))
  })) return false
  const keys = new Set<string>()
  return value.signals.every(row => {
    if (!isFormulaSignal(row, false) || !dates.has(row.date)) return false
    const key = `${row.date}/${row.code}`
    if (keys.has(key)) return false
    keys.add(key)
    return true
  })
}

function isFormulaSignal(row: unknown, daily: boolean): row is FormulaReplaySignal {
  if (!isRecord(row) || !isDay(row.date) ||
    typeof row.code !== 'string' || !/^\d{6}\.(SH|SZ)$/.test(row.code) ||
    typeof row.name !== 'string' || !row.name.trim() || typeof row.industry !== 'string' ||
    !(daily && row.daysAbove === null) && (!nonNegative(row.daysAbove) || !Number.isSafeInteger(row.daysAbove)) ||
    (row.daysAbove === null || row.daysAbove === 0 ? row.crossDate !== null : !isDay(row.crossDate) || row.crossDate > row.date) ||
    !isRecord(row.returns) || !isReturn(row.returns['2']) || !isReturn(row.returns['3']) ||
    !Array.isArray(row.formulas) || row.formulas.length === 0 || new Set(row.formulas).size !== row.formulas.length ||
    !row.formulas.every(name => REPLAY_FORMULAS.some(formula => formula === name))) return false
  if (daily) return (row.reportStatus === 'kept' || row.reportStatus === 'dropped') && typeof row.reportReason === 'string'
  return row.executions === undefined && row.reportStatus === undefined && row.reportReason === undefined
}

function isOpenExecution(value: ReplayExecution): boolean {
  return value.status === 'pending' || value.status === 'exitBlocked' || value.status === 'quoteMissing'
}

async function withDailyFormulaReplay(dir: string, base: Buffer, replay: FormulaReplay): Promise<FormulaReplay> {
  if (!replay.simulation?.available) return replay
  const invalid = (notice: 'mismatch' | 'invalid' = 'invalid'): FormulaReplay => ({ ...replay, dailyArchiveNotice: notice })
  try {
    const ledger = await readVersionedLedger(dir, 'formula-daily', MAX_FORMULA_LEDGER_BYTES)
    if (ledger.state === 'missing') return replay
    if (ledger.state === 'invalid') return invalid('invalid')
    const raw = ledger.value
    if (raw.sourceSha256 !== createHash('sha256').update(base).digest('hex')) return invalid('mismatch')
    if (!Array.isArray(raw.quoteSessions) || !raw.quoteSessions.every(isDay) ||
      !Array.isArray(raw.days) || !isRecord(raw.updates)) return invalid('invalid')
    const marketSessions = [...replay.sessions, ...raw.quoteSessions]
    if (!marketSessions.every((day, i) => i === 0 || marketSessions[i - 1]! < day)) return invalid('invalid')
    const dates = new Set(marketSessions)
    const positions = new Map(marketSessions.map((day, i) => [day, i]))
    const plan = (day: string, advance: number) => {
      const i = positions.get(day)
      return i === undefined ? undefined : marketSessions[i + advance]
    }
    const sessions = [...replay.sessions]
    const daily: FormulaReplaySignal[] = []
    for (const group of raw.days) {
      if (!isRecord(group) || !isDay(group.date) || group.date <= sessions.at(-1)! || !Array.isArray(group.signals)) return invalid('invalid')
      sessions.push(group.date)
      const codes = new Set<string>()
      for (const row of group.signals) {
        if (!isFormulaSignal(row, true) || row.date !== group.date || codes.has(row.code) || !isRecord(row.executions) ||
          !isExecution(row.executions[2], plan(row.date, 1), plan(row.date, 2), dates) ||
          !isExecution(row.executions[3], plan(row.date, 1), plan(row.date, 3), dates)) return invalid('invalid')
        codes.add(row.code)
        daily.push({ ...row, executions: { 2: verifiedExecution(row.executions[2]), 3: verifiedExecution(row.executions[3]) } })
      }
    }
    const pendingKeys = new Set<string>()
    const signals = replay.signals.map(signal => {
      const key = `${signal.date}/${signal.code}`
      const entry = (raw.updates as Record<string, unknown>)[key]
      if (entry === undefined) return signal
      pendingKeys.add(key)
      if (!isRecord(entry) || !signal.executions || Object.keys(entry).some(key => key !== '2' && key !== '3')) return null
      const row = { ...signal, returns: { ...signal.returns }, executions: { ...signal.executions } }
      for (const h of [2, 3] as const satisfies readonly ReplayHorizon[]) {
        const update = entry[h]
        if (update === undefined) continue
        if (!isOpenExecution(signal.executions[h]) || !isRecord(update) || !isReturn(update.rawReturn) ||
          !isExecution(update.execution, plan(signal.date, 1), plan(signal.date, h), dates)) return null
        row.executions[h] = verifiedExecution(update.execution)
        if (row.returns[h] === null && typeof update.rawReturn === 'number') row.returns[h] = update.rawReturn
      }
      return row
    })
    if (pendingKeys.size !== Object.keys(raw.updates).length || signals.some(signal => signal === null)) return invalid('invalid')
    const lastArchived = raw.days.length ? sessions.at(-1)! : undefined
    return { ...replay, sessions, signals: [...signals.filter(signal => signal !== null), ...daily],
      ...(lastArchived ? { importedThrough: lastArchived } : {}), quoteThrough: marketSessions.at(-1)! }
  } catch {
    return invalid('invalid')
  }
}

export async function readFormulaReplay(): Promise<FormulaReplayResult> {
  const dir = reportDir()
  if (dir === undefined) return { available: false, reason: 'missing' }
  const file = path.join(dir, 'replay', 'formula-250.json')
  try {
    if ((await stat(file)).size > MAX_BYTES) return { available: false, reason: 'invalid' }
    const base = await readFile(file)
    const raw: unknown = JSON.parse(base.toString('utf8'))
    if (!isFormulaReplay(raw)) return { available: false, reason: 'invalid' }
    const replay = await withSimulation(dir, base, raw, 'formula-250')
    return { available: true, replay: await withDailyFormulaReplay(dir, base, replay) }
  } catch (error) {
    return { available: false, reason: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'invalid' }
  }
}

/** 前向检验输入指纹（报告目录文件数、最新报告修改时间、交易日历修改时间）：未变时直接复用计算结果。 */
export async function forwardTestSignature(dir: string | undefined = reportDir()): Promise<string | undefined> {
  if (!dir) return undefined
  try {
    const reportsPath = path.join(dir, 'data')
    const names = (await readdir(reportsPath))
      .filter(name => name.endsWith('.json') && DAY_RE.test(name.slice(0, -5)))
      .sort()
    const newest = names.at(-1)
    const newestMtime = newest ? (await stat(path.join(reportsPath, newest))).mtimeMs : 0
    const calFile = amvCalendarFile()
    let calMtime = 0
    if (calFile) {
      try { calMtime = (await stat(calFile)).mtimeMs } catch { calMtime = 0 }
    }
    return `${dir}|${names.length}|${newest ?? ''}|${newestMtime}|${calMtime}`
  } catch {
    return undefined
  }
}
