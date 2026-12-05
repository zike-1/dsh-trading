/**
 * Z哥诊断卡与数据新鲜度（2026-11-04）：卡片各行与复制给 Z哥的提问；技能不可用时说明原因；
 * 新鲜度一行区分「全是本地」「之后来自行情接口」「本地没有这只」。
 *
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MarketLocaleKey } from '../src/client/contract.ts'

const net = vi.hoisted(() => ({
  review: null as unknown,
  reviewArgs: [] as unknown[],
  reviewDates: [] as Array<string | undefined>,
  status: null as unknown,
}))

vi.mock('../src/client/api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/client/api.ts')>()
  return {
    ...actual,
    runZtReview: async (codes: readonly string[], _source?: string, date?: string) => {
      net.reviewArgs.push(codes)
      net.reviewDates.push(date)
      return net.review as never
    },
    fetchDataStatus: async () => net.status as never,
  }
})

import { DataFreshness, ZtDiagnosisCard, cacheStillFresh, clampPos, clearZtReviewCache, closeNote, diagnosisLines, diagnosisPrompt, freshnessText } from '../src/client/ZtDiagnosisCard.tsx'
import { addWeekdays, hasOhlc, stateRuns } from '../src/client/ZtUi.tsx'

const t = (key: MarketLocaleKey, params?: Record<string, unknown>): string =>
  params === undefined ? key : `${key} ${JSON.stringify(params)}`

const item = {
  code: '600795',
  name: '国电电力',
  kept: false,
  reason: '近5日S1',
  reasons: [],
  view: {
    as_of: '20261104', close: 5.1, pct_chg: 1.2, brick: '第1块红砖', b1_today: 'B1', b1_streak: 2, b1_text: 'B1买点 J=-3',
    add_verdict: '可加仓', sells: ['S1'], line: '白线上方', boll_day: '中轨~上轨', boll_week: '下轨~中轨', flyaway: '', macd_veto: false,
  },
}
const amv = { date: '2026-11-04', state: 'BEAR', since: '2026-10-27', days_in_state: 7 }

describe('Z哥诊断卡', () => {
  it('用户查看港股盘中日线时能区分暂定卖点和收盘结论', async () => {
    // Given 主图最新一根尚未收盘，已有盘中卖点。
    const hkItem = { ...item, code: '00700.HK', view: { ...item.view, white: 4, yellow: 6, sells_today: ['S2'] } }
    net.review = { available: true, amv: null, dailyBar: { date: '2026-11-04', state: 'forming' }, items: [hkItem] }
    // When 在主图打开诊断并生成可复制文本。
    render(<ZtDiagnosisCard t={t} symbol="00700.HK" onClose={() => {}} />)
    await screen.findByText('zt.formingSells')
    const copied = diagnosisPrompt(t, hkItem, null, true)
    // Then 两处均保留盘中口径和价格与黄白线的关系。
    expect(screen.getByText(/zt.formingNote/).textContent).toContain('11-04')
    expect(screen.queryByText('zt.signalSession')).toBeNull()
    expect(copied).toContain('zt.formingAsOf')
    expect(copied).toContain('zt.formingSells: S2')
    expect(copied).toContain('zt.liveAbove')
    expect(copied).toContain('zt.liveBelow')
  })

  beforeEach(() => {
    net.review = null
    net.reviewArgs = []
    net.reviewDates = []
    net.status = null
    clearZtReviewCache()
  })
  afterEach(() => cleanup())

  it('算过的股票切走再切回来不重算；重新计算才再请求', async () => {
    net.review = { available: true, amv, items: [item] }
    const { rerender } = render(<ZtDiagnosisCard t={t} symbol="600795.SH" onClose={() => {}} />)
    await waitFor(() => { expect(screen.queryByText('S1')).not.toBeNull() })
    net.review = { available: true, amv, items: [{ ...item, code: '600900', name: '长江电力' }] }
    rerender(<ZtDiagnosisCard t={t} symbol="600900.SH" onClose={() => {}} />)
    await waitFor(() => { expect(screen.queryByText('长江电力')).not.toBeNull() })
    rerender(<ZtDiagnosisCard t={t} symbol="600795.SH" onClose={() => {}} />)
    await waitFor(() => { expect(screen.queryByText('国电电力')).not.toBeNull() })
    expect(net.reviewArgs).toEqual([['600795.SH'], ['600900.SH']])
    fireEvent.click(screen.getByRole('button', { name: 'zt.refresh' }))
    await waitFor(() => { expect(net.reviewArgs).toHaveLength(3) })
  })

  it('用户重新计算遇到单票错误后，再开诊断能恢复最新结果', async () => {
    // Given 同一只股票已有一次成功诊断，下一次计算因缺少日线而失败。
    net.review = { available: true, amv, items: [item] }
    const card = <ZtDiagnosisCard t={t} symbol="600795.SH" onClose={() => {}} />
    const { unmount } = render(card)
    await screen.findByText('国电电力')
    net.review = { available: true, amv, items: [{ ...item, view: { error: '缺少日线' } }] }
    // When 用户重新计算，看到单票错误后关闭诊断，等数据恢复再打开。
    fireEvent.click(screen.getByRole('button', { name: 'zt.refresh' }))
    await screen.findByText('缺少日线')
    unmount()
    net.review = { available: true, amv, items: [{ ...item, kept: true }] }
    render(card)
    // Then 重开时发起第三次请求，展示恢复后的入选判断。
    expect(await screen.findByText('zt.kept')).toBeTruthy()
    expect(screen.queryByText('缺少日线')).toBeNull()
    expect(net.reviewArgs).toEqual([['600795.SH'], ['600795.SH'], ['600795.SH']])
  })

  it('用户诊断结果可区分历史信号、当日信号和缺失的持仓条件', () => {
    // Given 诊断数据带有 B1 连续天数与历史 S1，缺少当日卖点信息。
    // When 生成卡片各行。
    const lines = Object.fromEntries(diagnosisLines(t, item, amv).map(line => [line.label, line.value]))
    // Then 有记录的历史卖点与缺少依据的当天状态分别显示。
    expect(lines['zt.label.verdict']).toBe('zt.verdictDropped {"reason":"近5日S1"}')
    expect(lines['zt.label.b1']).toBe('zt.b1Today {"kind":"B1","streak":2} · B1买点 J=-3')
    expect(lines['zt.sellHistory']).toBe('S1')
    expect(lines['zt.signalSession']).toBe('—')
    expect(lines['zt.holdingRule']).toBe('—')
    expect(lines['zt.label.macd']).toBe('zt.none')
    expect(lines['zt.label.amv']).toContain('"state":"amv.bear","days":7')
  })

  it('用户复制给 Z哥的提问带有历史卖点和行情日期', () => {
    // Given 当前选股复核有一条历史 S1 信号。
    // When 生成复制给 Z哥的提问。
    const prompt = diagnosisPrompt(t, item, amv)
    // Then 提问保留卖点类别和行情日期。
    expect(prompt.startsWith('zt.prompt ')).toBe(true)
    expect(prompt).toContain('zt.sellHistory: S1')
    expect(prompt).toContain('zt.asOf')
  })

  it('打开即按当前标的计算并显示；复制写进剪贴板', async () => {
    net.review = { available: true, amv, items: [item] }
    const writeText = vi.fn(async () => {})
    Object.assign(navigator, { clipboard: { writeText } })
    render(<ZtDiagnosisCard t={t} symbol="600795.SH" onClose={() => {}} />)
    await waitFor(() => { expect(screen.queryByText('S1')).not.toBeNull() })
    expect(net.reviewArgs).toEqual([['600795.SH']])
    fireEvent.click(screen.getByRole('button', { name: 'zt.copy' }))
    await waitFor(() => { expect(screen.queryByText('zt.copied')).not.toBeNull() })
    expect(writeText).toHaveBeenCalledWith(diagnosisPrompt(t, item, amv))
  })

  it('剪贴板接口被拒时退回传统复制', async () => {
    net.review = { available: true, amv, items: [item] }
    Object.assign(navigator, { clipboard: { writeText: vi.fn(async () => { throw new Error('denied') }) } })
    const execCommand = vi.fn(() => true)
    Object.assign(document, { execCommand })
    render(<ZtDiagnosisCard t={t} symbol="600795.SH" onClose={() => {}} />)
    await waitFor(() => { expect(screen.queryByText('S1')).not.toBeNull() })
    fireEvent.click(screen.getByRole('button', { name: 'zt.copy' }))
    await waitFor(() => { expect(screen.queryByText('zt.copied')).not.toBeNull() })
    expect(execCommand).toHaveBeenCalledWith('copy')
  })

  it('用户在日报旁查看港股 → 独立浮层显示参考标记与工作台名称', async () => {
    // Given 港股的上游名称是代码，工作台已有中文名称。
    net.review = { available: true, amv, items: [{ ...item, code: '00700.HK', name: '00700.HK', market: 'HK', notes: ['港股仅作参考'] }] }
    // When 用户打开港股诊断。
    render(<ZtDiagnosisCard t={t} symbol="00700.HK" name="腾讯控股" onClose={() => {}} />)
    // Then 诊断挂在独立浮层，保留参考标记并移除重复说明。
    await waitFor(() => { expect(screen.queryByText('腾讯控股')).not.toBeNull() })
    expect(screen.queryByText('zt.hkTag')).not.toBeNull()
    expect(screen.queryByText(/港股仅作参考/)).toBeNull()
    expect(screen.getByRole('dialog').parentElement).toBe(document.body)
    expect(screen.queryByText(/zt\.asOfShort|zt\.disclaimer/)).toBeNull()
  })

  it('用户查看白线低于黄线的历史收盘 → 分别比较两条线并标出卖点日期与持仓条件', () => {
    // Given 收盘价位于白黄线之间，S3 是历史信号。
    const view = { ...item.view, close: 10, white: 9, yellow: 11, sells: ['S3'], sells_today: [], sell_dates: { S3: ['20261102'] },
      flyaway: '第四块红砖，至少放飞一半', brick_trend: 'RED', red_bricks: 4 }
    // When 用户查看诊断。
    const lines = Object.fromEntries(diagnosisLines(t, { ...item, view }, amv).map(line => [line.label, line.value]))
    // Then 分别说明两条线的位置、卖点日期以及基于持仓的规则。
    expect(lines['zt.label.line']).toContain('"line":"zt.white","value":9,"relation":"zt.priceAbove"')
    expect(lines['zt.label.line']).toContain('"line":"zt.yellow","value":11,"relation":"zt.priceBelow"')
    expect(lines['zt.sellHistory']).toBe('S3 (11-02)')
    expect(lines['zt.signalSession']).toBe('zt.none')
    expect(lines['zt.holdingRule']).toBe('zt.fourthBrick')
  })

  it('用户从历史回放或历史日报打开诊断时按目标交易日复核并标注日期', async () => {
    // Given 用户正在查看 2026-06-15 的历史信号日。
    net.review = { available: true, amv, items: [{ ...item, view: { ...item.view, as_of: '20260615' } }] }
    // When 打开该标的的 Z 哥诊断。
    render(<ZtDiagnosisCard t={t} symbol="600795.SH" targetDate="2026-06-15" chartDate="2026-11-04" onClose={() => {}} />)
    await screen.findByText(/zt\.historicalTarget/)
    // Then 请求携带 20260615，且显示历史复盘日期说明。
    expect(net.reviewDates).toEqual(['20260615'])
    expect(screen.getByText(/zt\.historicalTarget/).textContent).toContain('2026-06-15')
  })

  it('缓存跨天、或跨过收盘补线窗口（15:05）就失效', () => {
    // Given 同一交易日不同时点的诊断计算记录。
    const at = (d: number, h: number, m = 0) => new Date(2026, 10, d, h, m).getTime()
    // When 在盘中、刚收盘（15:02→15:06）与盘后（16:00→20:00）分别检查新鲜度。
    // Then 15:05 前算出的缓存在 15:05 后失效重算，15:05 后算出的当日有效。
    expect(cacheStillFresh(at(5, 9, 1), at(5, 11, 0))).toBe(true)
    expect(cacheStillFresh(at(5, 15, 2), at(5, 15, 6))).toBe(false)
    expect(cacheStillFresh(at(5, 9, 1), at(5, 20, 0))).toBe(false)
    expect(cacheStillFresh(at(5, 16, 0), at(5, 20, 0))).toBe(true)
    expect(cacheStillFresh(at(4, 21, 0), at(5, 9, 0))).toBe(false)
  })

  it('价格不是今天的写明哪天收盘；走势按多空分段；工作日推算', () => {
    const now = new Date(2026, 10, 5, 10, 0)
    expect(closeNote(t, '20261104', now)).toBe('zt.closeOf {"date":"11-04"}')
    expect(closeNote(t, '20261105', now)).toBeUndefined()
    expect(stateRuns(['BEAR', 'BEAR', 'BULL', 'BULL', 'BEAR'])).toEqual([
      { bull: false, from: 0, to: 1 }, { bull: true, from: 1, to: 3 }, { bull: false, from: 3, to: 4 },
    ])
    expect(addWeekdays('20261104', 5)).toBe('2026-11-11')
  })

  it('活跃市值：每根都有开高低收才画 K 线', () => {
    const bar = { date: '2026-11-04', open: 1, high: 2, low: 0.5, close: 1.5, state: 'BULL' }
    expect(hasOhlc([bar, { ...bar, date: '2026-11-05' }])).toBe(true)
    expect(hasOhlc([bar, { date: '2026-11-05', close: 1.6 }])).toBe(false)
  })

  it('浮窗拖动时留在屏幕内（至少露出标题栏）', () => {
    const view = { width: 1600, height: 900 }
    expect(clampPos({ x: -50, y: -20 }, 340, view)).toEqual({ x: 0, y: 0 })
    expect(clampPos({ x: 1500, y: 2000 }, 340, view)).toEqual({ x: 1260, y: 860 })
    expect(clampPos({ x: 300, y: 200 }, 340, view)).toEqual({ x: 300, y: 200 })
  })

  it('技能不可用：写明原因，复制按钮不可用', async () => {
    net.review = { available: false, reason: 'python not found' }
    render(<ZtDiagnosisCard t={t} symbol="600795.SH" onClose={() => {}} />)
    await waitFor(() => { expect(screen.queryByText(/zt\.unavailable/)).not.toBeNull() })
    expect((screen.getByRole('button', { name: 'zt.copy' }) as HTMLButtonElement).disabled).toBe(true)
  })
})

describe('数据新鲜度', () => {
  afterEach(() => cleanup())

  it('三种情况的文字', () => {
    expect(freshnessText(t, null, '2026-11-04')).toBe('fresh.noLocal')
    expect(freshnessText(t, '2026-11-04', '2026-11-04')).toBe('fresh.local {"date":"2026-11-04"}')
    expect(freshnessText(t, '2026-11-03', '2026-11-04')).toBe('fresh.tail {"date":"2026-11-03"}')
  })

  it('显示本地日线与活跃市值的日期；接口失败时不显示', async () => {
    net.status = { localThrough: '2026-11-03', amvThrough: '2026-11-03' }
    render(<DataFreshness t={t} symbol="600795.SH" lastBarDate="2026-11-04" />)
    await waitFor(() => { expect(screen.queryByRole('status')?.getAttribute('title')).toBe('fresh.tail {"date":"2026-11-03"} · fresh.amv {"date":"2026-11-03"}') })
    cleanup()
    net.status = null
    render(<DataFreshness t={t} symbol="600795.SH" lastBarDate={null} />)
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(screen.queryByRole('status')).toBeNull()
  })
})
