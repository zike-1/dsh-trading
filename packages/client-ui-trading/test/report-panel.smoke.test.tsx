/**
 * ReportPanel 冒烟（2026-11-04）：默认打开最新一天的报告；点股票切图；切到前向检验显示结论与表格；
 * 没配置报告目录时说明原因。
 *
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MarketLocaleKey } from '../src/client/contract.ts'

const net = vi.hoisted(() => ({
  days: null as unknown,
  day: null as unknown,
  dayArgs: [] as string[],
  forward: null as unknown,
  selections: [] as unknown[],
  generationCalls: [] as boolean[],
}))

vi.mock('../src/client/api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/client/api.ts')>()
  return {
    ...actual,
    reportGeneration: async (start: boolean) => {
      net.generationCalls.push(start)
      return start ? { state: 'generated', date: '2026-11-19', published: true, reason: '' } : { state: 'idle' }
    },
    fetchReportDays: async () => net.days as never,
    fetchReportDay: async (date: string) => { net.dayArgs.push(date); return net.day as never },
    fetchForwardTest: async () => net.forward as never,
    putHostSelection: async (instrument: unknown) => { net.selections.push(instrument); return true },
  }
})

import { ReportPanel, pct, toSymbol } from '../src/client/ReportPanel.tsx'
import { formatPrice } from '../src/client/ZtUi.tsx'

const t = (key: MarketLocaleKey, params?: Record<string, unknown>): string =>
  params === undefined ? key : `${key} ${JSON.stringify(params)}`

const report = {
  date: '2026-11-04', data_date: '20261104', generated_at: '2026-11-04 20:03', behind_days: 0,
  amv: { date: '2026-11-04', state: 'BEAR', since: '2026-10-27', days_in_state: 7, pct_chg: -0.5, bull_at: 4, bear_at: null },
  holdings: [{ code: '600795', name: '国电电力', brick: '第1块红砖', add_verdict: '可加仓' }, { code: '600900', name: '长江电力', error: 'K线不足', close: 0, sells: [] }],
  picks: [{ code: '000530', name: '冰山冷热', reasons: ['金砖共振小4选出', '回调1块绿砖后翻红'] }],
  dropped: [{ code: '603009', name: '北特科技', reason: '近5日S2' }],
  dividend: { total: 50, white_above_yellow: true, b1: [] },
  follow_up: { summary: { 5: { count: 3, avg: 1.5, win_rate: 66.7, avg_excess: 0.8 } } },
  rules: { exclude: '近5日 S1/S2/S3' },
}

describe('ReportPanel', () => {
  beforeEach(() => {
    net.generationCalls = []
    net.days = null
    net.day = null
    net.dayArgs = []
    net.forward = null
    net.selections = []
  })
  afterEach(() => cleanup())

  it('用户点击重新生成后看到当天发布结果并重新读取报告', async () => {
    // Given 当日已有一份归档。
    net.days = { available: true, days: ['2026-11-19'] }
    render(<ReportPanel t={t} onClose={() => {}} />)
    await waitFor(() => expect(net.dayArgs).toEqual(['2026-11-19']))
    // When 用户从日报页签补跑。
    fireEvent.click(screen.getByRole('button', { name: 'report.regenerate' }))
    // Then 只发起一次生成，同一天的正文也重新读取。
    await waitFor(() => expect(net.dayArgs).toHaveLength(2))
    expect(screen.getByRole('status').textContent).toContain('report.regenerated')
    expect(net.generationCalls).toEqual([false, true])
  })

  it('用户打开最新日报即可看市场状态和入选理由，点股票切图', async () => {
    // Given 两份归档，最新一份包含空头状态与入选原因。
    net.days = { available: true, days: ['2026-11-04', '2026-11-03'] }
    net.day = { available: true, date: '2026-11-04', report }
    // When 用户打开面板。
    render(<ReportPanel t={t} onClose={() => {}} />)
    // Then 摘要保留当日市场状态，省略次日门槛与重复说明。
    await waitFor(() => { expect(screen.queryByText('冰山冷热')).not.toBeNull() })
    expect(net.dayArgs).toEqual(['2026-11-04'])
    expect(screen.queryByText('金砖共振小4选出')).not.toBeNull()
    expect(screen.queryByText('回调1块绿砖后翻红')).not.toBeNull()
    expect(screen.queryByText('近5日S2')).not.toBeNull()
    expect(screen.queryByText(/report\.analyzeFailed .*K线不足/)).not.toBeNull()
    expect(screen.queryByText('report.stateBear')).not.toBeNull()
    expect(screen.queryByText(/report\.amvMeta .*"days":7/)).not.toBeNull()
    expect(screen.queryByText('report.toBull')).toBeNull()
    expect(screen.queryByText('report.amvLead')).toBeNull()
    expect(screen.getByText('report.dividendTrendLead')).toBeTruthy()
    expect(screen.getByText('report.dividendTrendEmpty')).toBeTruthy()
    fireEvent.click(screen.getByText('冰山冷热'))
    expect(net.selections).toEqual([{ market: 'cn', symbol: '000530.SZ', name: '冰山冷热' }])
  })

  it('前向检验：显示结论与入选 / 被剔除 / 随机 / 上证', async () => {
    net.days = { available: true, days: ['2026-11-04'] }
    net.day = { available: true, date: '2026-11-04', report }
    const group = { days: 1, count: 2, avg: 1.2, win_rate: 50, beat_random_rate: 50, excess_vs_random: 0.4, excess_ci: null }
    net.forward = {
      available: true,
      result: {
        horizons: [5], report_days: 2, pending_days: 1, local_through: '20261111',
        summary: { 5: { picks: group, dropped: { ...group, avg: -0.3 }, verdict: '样本不足：已完成 1 个交易日', random_avg: 0.8, bench_avg: 0.2 } },
        by_source: { 我的B1: { 5: group } },
        days: [{ date: '20261104', picks: 2, dropped: 1, universe: { 5: 0.8 }, bench: { 5: 0.2 }, picks_avg: { 5: 1.2 }, dropped_avg: { 5: -0.3 } }],
        notes: ['基准不剔除 ST'],
      },
    }
    render(<ReportPanel t={t} onClose={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: 'report.tabForward' }))
    await waitFor(() => { expect(screen.queryByText('样本不足：已完成 1 个交易日')).not.toBeNull() })
    expect(screen.queryByText('forward.statRandom')).not.toBeNull()
    expect(screen.queryByText('-0.30%')).not.toBeNull()
    expect(screen.queryByText('基准不剔除 ST')).not.toBeNull()
  })

  it('没配置报告目录：写明原因', async () => {
    net.days = { available: false, reason: 'report directory is not configured' }
    render(<ReportPanel t={t} onClose={() => {}} />)
    await waitFor(() => { expect(screen.queryByText(/report\.unavailable/)).not.toBeNull() })
  })

  it('观察名单仅展示当日未剔除股票中的成交额第一名，今日选股显示各公式选出与留下明细', async () => {
    // Given 今日报告中 B1选股选出1只被剔除、金砖共振选出28只留下15只，且成交额第1名广汇能源已被剔除、家家悦为留下第1名。
    net.days = { available: true, days: ['2026-12-07'] }
    net.day = {
      available: true,
      date: '2026-12-07',
      report: {
        ...report,
        date: '2026-12-07',
        data_date: '20261207',
        blocks: [
          { name: 'B1选股', formula: '知行超级B1', known: true, count: 1 },
          { name: '金砖共振', formula: '金砖共振小4', known: true, count: 28 },
        ],
        picks: [{ code: '603708', name: '家家悦', sources: ['金砖共振'], reasons: ['金砖共振选出'] }],
        dropped: [
          { code: '603466', name: '风语筑', sources: ['B1选股'], reason: '近5日红砖翻绿' },
          { code: '600256', name: '广汇能源', sources: ['金砖共振'], reason: 'MACD一票否决' },
        ],
      },
      goldObservation: {
        version: 2,
        after: '2026-11-22',
        start: '2026-12-07',
        target: 20,
        quoteThrough: '2026-12-07',
        closed: false,
        terms: { engine: 'RQAlpha', version: '6.5.0', budget: 10000, slippageBp: 5, commissionBp: 2.5, minimumCommission: 5 },
        metrics: { 2: { days: 0, top: null, all: null, delta: null }, 3: { days: 0, top: null, all: null, delta: null } },
        days: [
          {
            date: '2026-12-07',
            state: 'ranked',
            candidates: [
              { code: '600256.SH', name: '广汇能源', reportStatus: 'dropped', amount: 1090056270 },
              { code: '603708.SH', name: '家家悦', reportStatus: 'kept', amount: 488787852 },
            ],
            outcomes: {
              2: { top: null, all: null, topStatus: null, reason: '' },
              3: { top: null, all: null, topStatus: null, reason: '' },
            },
          },
        ],
      },
    }

    // When 渲染报告面板。
    const { container } = render(<ReportPanel t={t} onClose={() => {}} />)

    // Then 观察名单卡片只展示留下的家家悦（不展示已剔除的广汇能源），且今日选股顶部显示各公式选出与留下只数。
    await waitFor(() => {
      expect(screen.queryByText(/report\.blockSummaryItem .*"name":"B1选股","raw":1,"kept":0/)).not.toBeNull()
    })
    expect(screen.queryByText(/report\.blockSummaryItem .*"name":"金砖共振","raw":28,"kept":1/)).not.toBeNull()
    const obsCard = container.querySelector('[data-dshtrading-gold-observation]')
    expect(obsCard).not.toBeNull()
    expect(obsCard!.textContent).toContain('家家悦 603708.SH')
    expect(obsCard!.textContent).not.toContain('广汇能源')
  })

  it('展示沪深300 ETF穿透率与近几日走势折线图', async () => {
    net.days = { available: true, days: ['2026-12-07'] }
    net.day = {
      available: true,
      date: '2026-12-07',
      report: {
        ...report,
        date: '2026-12-07',
        data_date: '20261207',
        etf_penetration: {
          trade_date: '2026-12-07',
          penetration_pct: 2.7,
          delta_pct: 0.02,
          delta_5d_pct: 0.11,
          etf_total_aum_yi: 6117.5,
          benchmark_924_pct: 5.2,
          level: 'NORMAL',
          status: '中性常态区',
          hint: '约为 924 峰值的一半左右',
          series: [
            { date: '2026-12-04', penetration_pct: 2.68 },
            { date: '2026-12-07', penetration_pct: 2.7 },
          ],
        },
        csi300_thermometer: {
          status: '常态波动',
          level: 'NORMAL',
          today_amount_yi: 184.5,
          vol_ratio: 0.65,
          hint: '量能正常',
        },
      },
    }
    const { container } = render(<ReportPanel t={t} onClose={() => {}} />)
    await waitFor(() => expect(container.querySelector('[data-dshtrading-etf-penetration]')).not.toBeNull())
    const card = container.querySelector('[data-dshtrading-thermometer]')!
    expect(card.textContent).toContain('2.70%')
    expect(card.textContent).toContain('中性常态区')
    expect(card.textContent).toContain('924峰值5.2%')
    expect(card.textContent).toContain('184.5亿')
    expect(card.querySelector('svg')).not.toBeNull()
    const tips = card.querySelectorAll('[role="tooltip"]')
    expect(tips.length).toBe(2)
    expect(tips[0]?.textContent).toContain('自由流通市值')
    expect(tips[1]?.textContent).toContain('20日均量')
  })

  it('格式化：收益正负号与交易所后缀', () => {
    expect(pct(1.234)).toBe('+1.23%')
    expect(pct(-0.5)).toBe('-0.50%')
    expect(pct(null)).toBe('—')
    expect(toSymbol('600795')).toBe('600795.SH')
    expect(toSymbol('000530')).toBe('000530.SZ')
    expect(toSymbol('920001')).toBe('920001.BJ')
    expect(formatPrice(9.75)).toBe('9.75')
    expect(formatPrice(0.856)).toBe('0.856')
  })
})
