/**
 * Shell 面（最小结构镜像）：client-ui-strategies 不 import
 * client-ui-trading 的内部模块（插件间协作一律走 cordis 服务 inject），
 * 这里只镜像视图用到的纯类型/纯函数面——类型漂移的代价是编译期可见，
 * 行为面（fetch/SSE）全部经 tradingBridge 服务。
 *
 * readJson/writeJson 是 localStorage 纯工具（shell 同款实现，~20 行），
 * 镜像成本低于为此在服务面开洞。
 */

/** shell selection store 的最小形状面（hook selector 的输入类型）。 */
export interface SelectionState {
  instrument: { market: string; symbol: string; name?: string } | null
}

/** 右侧「选股 / 策略结果」面板单条数据形状（与 shell screener-results-store 结构对齐）。 */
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

/** 同步到右侧面板的结果载荷。 */
export interface StrategyRightPanelPayload {
  kind: 'screener' | 'backtest'
  title: string
  groupName: string
  items: StrategyRightPanelItem[]
  activeKey?: string | undefined
}

export function hasStoredKey(key: string): boolean {
  try {
    return localStorage.getItem(key) !== null
  } catch {
    return false
  }
}

/** localStorage read that survives unavailable storage (privacy mode) and corrupt JSON. */
export function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key)
    if (raw === null) return fallback
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

/** localStorage write that survives unavailable storage. */
export function writeJson(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    /* storage unavailable — session-only degradation */
  }
}