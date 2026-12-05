import { describe, expect, it } from 'vitest'
import type { Interval, Kline } from '@dshtrading/api'
import { fakeMarketService } from '@dshtrading/test-support'
import { TradingBridge, createBridgeHost, dispatchBridgeRequest } from '../src/bridge.ts'
import { createZtTdxRunner, type ZtChartSnapshot } from '../src/tdx-formula.ts'
import { ztHkDailyBarState, ztHkSnapshotNeedsClose } from '../src/zt-chart-diagnosis.ts'

const symbol = '00700.HK'

function dailyBars(count: number): ZtChartSnapshot['bars'] {
  const bars: ZtChartSnapshot['bars'] = []
  for (let index = 0; bars.length < count; index += 1) {
    const date = new Date(Date.UTC(2022, 0, 3 + index))
    if (date.getUTCDay() === 0 || date.getUTCDay() === 6) continue
    bars.push({ date: date.toISOString().slice(0, 10), open: 400, high: 410, low: 390, close: 402, volume: 5000 })
  }
  return bars
}

function diagnosisFixture(
  getKlines: (symbol: string, interval: Interval, limit?: number) => Promise<Kline[]>,
  item?: { code: string; view: Record<string, unknown> },
) {
  const commands: { args: readonly string[]; snapshot: ZtChartSnapshot | undefined }[] = []
  const runner = createZtTdxRunner({
    skillDir: 'C:/skill',
    exec: async (_python, args, _options, stdin) => {
      const snapshot = stdin === undefined ? undefined : JSON.parse(stdin) as ZtChartSnapshot
      commands.push({ args, snapshot })
      const last = snapshot?.bars.at(-1)
      return JSON.stringify({ ok: true, items: [item ?? { code: symbol, market: 'HK', view: { as_of: last?.date.replaceAll('-', ''), close: last?.close } }] })
    },
  })
  const service = fakeMarketService({ getKlines, klineCapabilities: () => [{ interval: '1d', maxBars: 800 }] })
  const bridge = new TradingBridge(createBridgeHost({
    legacy: () => undefined,
    registry: { active: market => market === 'hk' ? { provider: 'tencent', service } : undefined },
    tdxFormula: runner,
  }))
  return {
    commands,
    request: (body: unknown) => dispatchBridgeRequest(bridge, 'POST', '/zt/review', new URLSearchParams(), body),
  }
}

describe('港股图表诊断', () => {
  it('用户尚无图表快照时由主图行情桥获取 750 根日线并交给技能', async () => {
    // Given 港股源有连续前复权日线，标的尚未绘制日线图
    const bars = dailyBars(750)
    const calls: { symbol: string; interval: Interval; limit: number | undefined }[] = []
    const { request, commands } = diagnosisFixture(async (requested, interval, limit) => {
      calls.push({ symbol: requested, interval, limit })
      return bars.map(row => ({ ...row, openTime: Date.parse(row.date), closeTime: Date.parse(row.date) + 86_400_000 - 1 }))
    })
    const latest = bars.at(-1)!

    // When 交易员打开这只股票的 Z 哥诊断
    const result = await request({ codes: [symbol], diagnosis: true })

    // Then 原始 OHLCV 和整个热身窗口一起进 stdin，显示末根日线的确切日期
    expect(calls).toEqual([{ symbol, interval: '1d', limit: 750 }])
    expect(commands).toEqual([{ args: ['-m', 'modules.cli', 'review', '--codes', symbol, '--bars-stdin'], snapshot: { symbol, bars } }])
    expect(result.payload).toMatchObject({ available: true, dailyBar: { date: latest.date, state: 'closed' }, items: [{ view: { close: latest.close } }] })
  })

  it('用户打开默认窗口已补当日蜡烛的港股时，完整传递含额外一根的图表快照', async () => {
    // Given 图表已取得 750 根行情，并增加了当日蜡烛
    const bars = dailyBars(751)
    const last = bars.at(-1)!
    last.close = 405
    const chartSnapshot = { symbol, bars }
    const { request, commands } = diagnosisFixture(async () => { throw new Error('the snapshot supplies the bars') })

    // When 图表把实际绘制的序列随诊断请求发出
    const result = await request({ codes: [symbol], diagnosis: true, chartDate: last.date, chartSnapshot })

    // Then 技能使用第 751 根图表 bar，既有末根以其原 OHLCV 传入
    expect(commands[0]?.snapshot).toEqual(chartSnapshot)
    expect(result.payload).toMatchObject({ available: true, dailyBar: { date: last.date }, items: [{ view: { close: 405 } }] })
  })

  it('用户的选股日期或公式混入当前图表诊断时收到协议错误', async () => {
    // Given 带行情快照的当前诊断请求
    const chartSnapshot = { symbol, bars: dailyBars(1) }
    const { request, commands } = diagnosisFixture(async () => [])
    const diagnosis = { codes: [symbol], diagnosis: true, chartSnapshot }

    // When 请求额外附带历史日期、公式，或在历史模式中提交快照
    const rejected = await Promise.allSettled([
      request({ ...diagnosis, date: '20221121' }),
      request({ ...diagnosis, source: 'historic B1' }),
      request({ codes: [symbol], date: '20221121', chartSnapshot }),
    ])

    // Then 三种混用均无法执行技能
    expect(rejected).toMatchObject(Array(3).fill({ status: 'rejected', reason: { status: 400 } }))
    expect(commands).toEqual([])
  })

  it('用户在行情落后于图表或行情服务失败时收到不可用及对应原因', async () => {
    // Given 一条落后于图表的日线，以及一条物理断开的行情服务
    const old = diagnosisFixture(async () => [{ openTime: Date.UTC(2022, 0, 3), closeTime: Date.UTC(2022, 0, 4) - 1, open: 400, high: 410, low: 390, close: 402, volume: 5000 }])
    const failed = diagnosisFixture(async () => { throw new Error('fixture connection failed') })

    // When 交易员打开没有快照的港股诊断
    const body = { codes: [symbol], diagnosis: true, chartDate: '2022-01-04' }
    const oldResult = await old.request(body)
    const failedResult = await failed.request(body)

    // Then 两种情况有各自的原因，且没有把旧数据交给技能
    expect(oldResult.payload).toEqual({ ok: true, available: false, reason: 'Hong Kong daily bars end on 2022-01-03. The chart date is 2022-01-04.' })
    expect(failedResult.payload).toEqual({ ok: true, available: false, reason: 'Hong Kong daily bars unavailable: fixture connection failed' })
    expect([...old.commands, ...failed.commands]).toEqual([])
  })

  it('用户在港股收市竞价结束前看到形成中的日线，结束后查询收盘线', () => {
    // Given 港股当地日期和竞价结束前后的时点
    const date = '2024-11-22'
    const duringAuction = new Date('2024-11-22T08:09:59Z')
    const afterAuction = new Date('2024-11-22T08:10:00Z')

    // When 判断同一根日线和随图表提交的快照
    const states = [ztHkDailyBarState(date, duringAuction), ztHkDailyBarState(date, afterAuction)]
    const confirmations = [ztHkSnapshotNeedsClose(date, duringAuction), ztHkSnapshotNeedsClose(date, afterAuction)]

    // Then 收市竞价结束后需要通过行情桥确认日线
    expect(states).toEqual(['forming', 'closed'])
    expect(confirmations).toEqual([false, true])
  })

  it('用户收到具体的历史不足原因，同日期的其他标的结果被拒绝', async () => {
    // Given 技能分别报告日线不足及返回同日其他代码
    const chartSnapshot = { symbol, bars: dailyBars(1) }
    const short = diagnosisFixture(async () => [], { code: symbol, view: { error: '港股日线不足 120 根' } })
    const wrong = diagnosisFixture(async () => [], { code: '09988.HK', view: { as_of: '20220103' } })

    // When 交易员诊断腾讯
    const body = { codes: [symbol], diagnosis: true, chartSnapshot }
    const [shortResult, wrongResult] = await Promise.all([short.request(body), wrong.request(body)])

    // Then 保留分析失败的具体原因，标的不一致的结果不作为诊断返回
    expect(shortResult.payload).toEqual({ ok: true, available: false, reason: '港股日线不足 120 根' })
    expect(wrongResult.payload).toEqual({ ok: true, available: false, reason: 'Hong Kong diagnosis did not return a result for 00700.HK' })
  })
})
