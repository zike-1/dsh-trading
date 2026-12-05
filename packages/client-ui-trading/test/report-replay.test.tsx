/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import type { DividendReplay, DividendReplaySignal, FormulaReplay, ReplayExecution } from '@dshtrading/api'
import { ReplayView } from '../src/client/ReportReplay.tsx'
import type { ReportTranslate } from '../src/client/ReportPanel.tsx'

const t: ReportTranslate = (key, params) => params ? `${key} ${JSON.stringify(params)}` : key
const signal: DividendReplaySignal = {
  date: '2026-11-17', code: '600795', name: '国电电力', industry: 'power',
  crossDate: '2026-11-02', daysAbove: 12, returns: { 2: 5, 3: -2 },
}
const replay: DividendReplay = {
  version: 1, universeSize: 132, sessions: ['2026-11-17', '2026-11-18', '2026-11-19', '2026-11-20'],
  signals: [
    signal,
    { ...signal, code: '600011', name: '华能国际', returns: { 2: 3, 3: 8 } },
    { ...signal, date: '2026-11-18', returns: { 2: -4, 3: null } },
    { ...signal, date: '2026-11-18', code: '600016', name: '民生银行', industry: 'bank', daysAbove: 6, crossDate: '2026-11-11', returns: { 2: 1, 3: null } },
  ],
}

describe('历史回放', () => {
  afterEach(cleanup)

  it('用户筛选行业、站上天数和退出日后看到分别按逐笔与日期计算的收益', () => {
    // Given 两个信号日的交易笔数不同，并有尚未到达 T+3 的信号。
    render(<ReplayView replay={replay} t={t} onStock={() => {}} />)
    // When 选择电力与超过 10 天。
    fireEvent.change(screen.getByLabelText('replay.industry'), { target: { value: 'power' } })
    fireEvent.change(screen.getByLabelText('replay.age'), { target: { value: 'late' } })
    // Then 同日多笔先平均后，按日收益与逐笔收益不同。
    expect(screen.getByText('+1.33%')).toBeTruthy()
    expect(screen.getByText('0.00%')).toBeTruthy()
    expect(screen.getByText('replay.counts {"total":3,"ready":3,"days":2}')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('replay.exit'), { target: { value: '3' } })
    expect(screen.getAllByText('+3.00%')).toHaveLength(2)
    expect(screen.getByText('replay.pending {"count":1}')).toBeTruthy()
    expect(screen.getByText('replay.counts {"total":3,"ready":2,"days":1}')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('replay.age'), { target: { value: 'early' } })
    expect(screen.getByText('replay.noMatches')).toBeTruthy()
  })

  it('用户能展开贡献最高的日期和股票，并从逐笔记录打开个股', async () => {
    // Given 一只股票跨两日出现，另一只股票集中在收益最高的一天。
    const selected: Array<Array<string | null>> = []
    const { container } = render(<ReplayView replay={replay} t={t} onStock={(row, target) => { selected.push([row.code, row.date, row.crossDate, target]) }} />)
    // When 打开日期贡献与股票贡献。
    fireEvent.click(screen.getByText('replay.byDate'))
    fireEvent.click(screen.getByText('replay.byStock'))
    const dateSummary = await screen.findByText('2026-11-17', { selector: 'summary span span' })
    const stockList = screen.getByText('replay.byStock').closest('details')!
    await within(stockList).findByText(/华能国际/)
    expect(container.querySelector('details')?.querySelector(':scope > details > summary')?.textContent).toContain('华能国际')
    expect(dateSummary.closest('details')?.parentElement?.querySelector(':scope > details > summary')?.textContent).toContain('2026-11-17')
    fireEvent.click(dateSummary)
    // Then 日期下保留原始信号，并能选中对应图表。
    const dateDetails = dateSummary.closest('details')!
    expect((await within(dateDetails).findByRole('table')).textContent).toContain('+5.00%')
    fireEvent.click(within(dateDetails).getByRole('button', { name: '国电电力' }))
    fireEvent.click(within(dateDetails).getAllByRole('button', { name: 'replay.focusCross {"date":"2026-11-02"}' })[0]!)
    expect(selected).toEqual([['600795', '2026-11-17', '2026-11-02', 'signal'], ['600795', '2026-11-17', '2026-11-02', 'cross']])
  })

  it('用户切换模拟净收益时保留筛选并能核对成交及未成交原因', async () => {
    // Given 同一筛选中有一笔已成交和一笔被涨停挡住的信号。
    const fill: ReplayExecution = {
      status: 'filled', reason: '', quantity: 900, plannedExit: '2026-11-19',
      entry: { date: '2026-11-18', price: 10.005, fees: 5.09 }, exit: { date: '2026-11-19', price: 10.45, fees: 9.80 },
      dividend: 0, dividendTax: 0, netReturn: 4.28,
    }
    const rejected: ReplayExecution = { ...fill, status: 'buyRejected', reason: '开盘涨停', quantity: null,
      entry: null, exit: null, dividend: null, dividendTax: null, netReturn: null }
    const simulated: DividendReplay = {
      ...replay, signals: [
        { ...signal, executions: { 2: fill, 3: fill } },
        { ...signal, code: '600011', name: '华能国际', returns: { 2: 3, 3: 8 }, executions: { 2: rejected, 3: rejected } },
      ],
      simulation: { available: true, terms: { engine: 'RQAlpha', version: '6.5.0', budget: 10000,
        slippageBp: 5, commissionBp: 2.5, minimumCommission: 5 } },
    }
    const { container } = render(<ReplayView replay={simulated} t={t} onStock={() => {}} />)
    const summary = within(container.querySelector<HTMLElement>('[data-replay-summary]')!)
    // When 用户选择电力、超过 10 天后由原始切换到模拟。
    fireEvent.change(screen.getByLabelText('replay.industry'), { target: { value: 'power' } })
    fireEvent.change(screen.getByLabelText('replay.age'), { target: { value: 'late' } })
    expect(summary.getAllByText('+4.00%')).toHaveLength(2)
    fireEvent.click(screen.getByRole('button', { name: 'replay.netReturn' }))
    // Then 未成交不按零收益计，逐笔保留原始行、成交费用和拒单原因。
    expect(summary.getAllByText('+4.28%')).toHaveLength(2)
    expect(summary.getByText('replay.counts {"total":2,"ready":1,"days":1}')).toBeTruthy()
    expect((screen.getByLabelText('replay.industry') as HTMLSelectElement).value).toBe('power')
    expect((screen.getByLabelText('replay.age') as HTMLSelectElement).value).toBe('late')
    const disclosures = screen.getByText('replay.trades')
    fireEvent.click(disclosures)
    const details = within(disclosures.closest('details')!)
    fireEvent.click(await details.findByRole('button', { name: 'replay.executionDetails {"name":"国电电力","date":"2026-11-17"}' }))
    expect(details.getByText('2026-11-18 · ¥10.0050')).toBeTruthy()
    expect(details.getByText('¥9.80')).toBeTruthy()
    fireEvent.click(details.getByRole('button', { name: 'replay.executionDetails {"name":"华能国际","date":"2026-11-17"}' }))
    expect(details.getByText('开盘涨停')).toBeTruthy()
  })

  it('用户切换公式后保留信号日筛选并看到零入选，未站上的票只有信号日链接', () => {
    // Given 同一天只有金砖共振入选，白线尚未站上。
    const unavailable = { kind: 'unavailable' } as const
    const formulaReplay: FormulaReplay = {
      ...replay, signals: [{ ...signal, formulas: ['金砖共振'], daysAbove: 0, crossDate: null }],
      checks: { B1选股: unavailable, 金砖共振: unavailable, 金砖修正: unavailable },
    }
    const { rerender } = render(<ReplayView replay={formulaReplay} t={t} onStock={() => {}} />)
    // When 选择日期与命中的公式。
    fireEvent.change(screen.getByLabelText('replay.signalDate', { selector: 'select' }), { target: { value: signal.date } })
    rerender(<ReplayView replay={formulaReplay} formula="金砖共振" t={t} onStock={() => {}} />)
    const table = within(screen.getByRole('table'))
    // Then 逐笔可见且没有站上日操作，切回 B1 后原日期仍然选中。
    expect(table.getByRole('button', { name: signal.name })).toBeTruthy()
    expect(table.queryByRole('button', { name: /replay.focusCross/ })).toBeNull()
    rerender(<ReplayView replay={formulaReplay} formula="B1选股" t={t} onStock={() => {}} />)
    expect(screen.getByText('replay.noMatches')).toBeTruthy()
    expect((screen.getByLabelText('replay.signalDate', { selector: 'select' }) as HTMLSelectElement).value).toBe(signal.date)
  })
})
