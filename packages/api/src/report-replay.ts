export type DividendIndustry = 'power' | 'bank' | 'insurance'
export type ReplayHorizon = 2 | 3

export type ReplayExecutionStatus = 'filled' | 'delayed' | 'buyRejected' | 'exitBlocked' | 'pending' | 'quoteMissing'

export interface ReplayFill {
  date: string
  price: number
  fees: number
}

export interface ReplayExecution {
  status: ReplayExecutionStatus
  reason: string
  quantity: number | null
  exitQuantity?: number
  plannedExit: string | null
  entry: ReplayFill | null
  exit: ReplayFill | null
  dividend: number | null
  dividendTax: number | null
  netReturn: number | null
}

export interface ReplaySimulationTerms {
  engine: 'RQAlpha'
  version: string
  budget: number
  slippageBp: number
  commissionBp: number
  minimumCommission: number
}

export interface GoldObservation {
  version: 2
  after: string
  start: string | null
  target: number
  quoteThrough: string
  terms: ReplaySimulationTerms
  days: Array<{
    date: string
    state: 'noReport' | 'noAmounts' | 'noSignal' | 'ranked'
    candidates: Array<{ code: string; name: string; amount: number; reportStatus: 'kept' | 'dropped' }> | null
    outcomes: Record<ReplayHorizon, { top: number | null; all: number | null; topStatus: ReplayExecutionStatus | null; reason: string }>
  }>
  metrics: Record<ReplayHorizon, { days: number; top: number | null; all: number | null; delta: number | null }>
}

export interface ReplaySignal {
  date: string
  code: string
  name: string
  industry: string
  crossDate: string | null
  daysAbove: number | null
  returns: Record<ReplayHorizon, number | null>
  executions?: Record<ReplayHorizon, ReplayExecution>
}

export interface DividendReplaySignal extends ReplaySignal {
  industry: DividendIndustry
  crossDate: string
  daysAbove: number
}

export const REPLAY_FORMULAS = ['B1选股', '金砖共振', '金砖修正'] as const
export type ReplayFormula = (typeof REPLAY_FORMULAS)[number]

export interface FormulaReplaySignal extends ReplaySignal {
  formulas: ReplayFormula[]
  reportStatus?: 'kept' | 'dropped'
  reportReason?: string
}

export type FormulaReplayCheck =
  | { kind: 'unavailable' }
  | {
    kind: 'fullNative' | 'latestNative'
    name: string
    date?: string
    validPairs: number
    matchedSignals: number
    localOnly: number
    nativeOnly: number
  }

export interface FormulaReplay {
  version: 1
  sessions: string[]
  universeSize: number
  signals: FormulaReplaySignal[]
  checks: Record<ReplayFormula, FormulaReplayCheck>
  importedThrough?: string
  quoteThrough?: string
  dailyArchiveNotice?: 'mismatch' | 'invalid'
  simulation?: ReplaySimulation
}

export type FormulaReplayResult =
  | { available: true; replay: FormulaReplay }
  | { available: false; reason: 'missing' | 'invalid' }

/** Historical Zettaranc dividend B1 signals with white above yellow, imported locally. */
export interface DividendReplay {
  version: 1
  sessions: string[]
  universeSize: number
  signals: DividendReplaySignal[]
  simulation?: ReplaySimulation
}

export type ReplaySimulation = { available: true; terms: ReplaySimulationTerms } | { available: false }

export type DividendReplayResult =
  | { available: true; replay: DividendReplay }
  | { available: false; reason: 'missing' | 'invalid' }
