/**
 * 右侧「选股 / 策略结果」面板共享 Store：
 * - screenerPanelStore：控制 SessionRail 右侧漏斗页签的开合（点击「看K线」时跨树自动展开）；
 * - strategyResultsStore：承载中栏「策略」（选股策略命中列表 / 量化策略回测交易列表）同步过来的条目，
 *   让用户切回中栏 K 线看图时，可直接在右侧逐只点选、上下切换或一键存为自选分组；
 * - stageViewRequestStore：允许右侧面板「返回策略页」按钮跨树切回中栏视图。
 */
import { createObservable } from './store.ts'

export interface StrategyRightPanelItem {
  key: string
  market: string
  symbol: string
  name?: string | undefined
  badge?: string | undefined
  badgeTone?: 'up' | 'down' | 'neutral' | undefined
  subtitle?: string | undefined
  reason: string
  signalDate?: string | undefined
  entryDate: string
  exitDate?: string | undefined
}

export interface StrategyRightPanelPayload {
  kind: 'screener' | 'backtest'
  title: string
  groupName: string
  items: StrategyRightPanelItem[]
  activeKey?: string | undefined
}

const openStore = createObservable<boolean>(false)
export const screenerPanelStore = {
  subscribe: openStore.subscribe,
  getSnapshot: openStore.getSnapshot,
}
export function setScreenerPanelOpen(open: boolean): void {
  openStore.set(open)
}

const tabStore = createObservable<'strategy' | 'tdx'>('tdx')
export const screenerPanelTabStore = {
  subscribe: tabStore.subscribe,
  getSnapshot: tabStore.getSnapshot,
}
export function setScreenerPanelTab(tab: 'strategy' | 'tdx'): void {
  tabStore.set(tab)
}

const resultsStore = createObservable<StrategyRightPanelPayload | null>(null)
export const strategyResultsStore = {
  subscribe: resultsStore.subscribe,
  getSnapshot: resultsStore.getSnapshot,
}

export function publishStrategyResults(
  payload: StrategyRightPanelPayload,
  options?: { openPanel?: boolean | undefined; activeKey?: string | undefined },
): void {
  const activeKey = options?.activeKey ?? payload.activeKey ?? payload.items[0]?.key
  resultsStore.set({
    ...payload,
    ...(activeKey !== undefined ? { activeKey } : {}),
  })
  if (payload.items.length > 0 || options?.openPanel) {
    tabStore.set('strategy')
  }
  if (options?.openPanel) {
    openStore.set(true)
  }
}

export function setActiveStrategyResultKey(key: string): void {
  const cur = resultsStore.getSnapshot()
  if (!cur || cur.activeKey === key) return
  resultsStore.set({ ...cur, activeKey: key })
}

export function resetScreenerResultsStore(): void {
  openStore.set(false)
  tabStore.set('tdx')
  resultsStore.set(null)
  itemSelectHandler = null
}

let stageSeq = 0
const stageReqStore = createObservable<{ view: string; seq: number } | null>(null)
export const stageViewRequestStore = {
  subscribe: stageReqStore.subscribe,
  getSnapshot: stageReqStore.getSnapshot,
}
export function requestStageView(view: string): void {
  stageSeq += 1
  stageReqStore.set({ view, seq: stageSeq })
}

type ItemSelectHandler = (item: StrategyRightPanelItem, kind: 'screener' | 'backtest') => void
let itemSelectHandler: ItemSelectHandler | null = null

export function registerStrategyItemSelectHandler(handler: ItemSelectHandler | null): void {
  itemSelectHandler = handler
}

export function invokeStrategyItemSelect(item: StrategyRightPanelItem, kind: 'screener' | 'backtest'): boolean {
  if (itemSelectHandler === null) return false
  itemSelectHandler(item, kind)
  return true
}
