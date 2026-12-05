/**
 * 每日报告读取（2026-11-04）：只读 reportDir/data 下的 YYYY-MM-DD.json，最新在前；
 * 日期参数只接受 YYYY-MM-DD；没配置时 available:false。
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { TradingBridge, createBridgeHost, dispatchBridgeRequest } from '../src/bridge.ts'
import { createZtTdxRunner } from '../src/tdx-formula.ts'

it('用户读取历史回放时只得到完整且格式有效的本机快照', async () => {
  // Given 独立的报告目录中还没有回放快照。
  const dir = await mkdtemp(join(tmpdir(), 'dividend-replay-'))
  const previous = process.env.DSH_TRADING_REPORT_DIR
  process.env.DSH_TRADING_REPORT_DIR = dir
  const bridge = new TradingBridge(createBridgeHost({ legacy: () => undefined }))
  const file = join(dir, 'replay', 'dividend-b1.json')
  const simulationFile = join(dir, 'replay', 'dividend-b1-rqalpha.json')
  const signal = { date: '2026-11-19', code: '000591', name: '太阳能', industry: 'power',
    crossDate: '2026-11-13', daysAbove: 5, returns: { 2: null, 3: null } }
  const replay = { version: 1, sessions: ['2026-11-19', '2026-11-20'], universeSize: 132, signals: [signal] }
  try {
    expect(await dispatchBridgeRequest(bridge, 'GET', '/reports/replay', new URLSearchParams())).toMatchObject({
      status: 200, payload: { available: false, reason: 'missing' },
    })
    await mkdir(join(dir, 'replay'))
    // When 读取有重复信号的文件，随后改成有效快照再读取。
    await writeFile(file, JSON.stringify({ ...replay, signals: [signal, signal] }))
    expect(await dispatchBridgeRequest(bridge, 'GET', '/reports/replay', new URLSearchParams())).toMatchObject({
      status: 200, payload: { available: false, reason: 'invalid' },
    })
    const base = JSON.stringify(replay)
    await writeFile(file, base)
    // Then 无路径参数的读入口返回完整快照，缺少收益的周期仍为 null。
    expect(await dispatchBridgeRequest(bridge, 'GET', '/reports/replay', new URLSearchParams())).toMatchObject({
      status: 200, payload: { available: true, replay },
    })
    const pending = {
      status: 'pending', reason: '', quantity: 100, plannedExit: null,
      entry: { date: '2026-11-20', price: 10.005, fees: 5.01 },
      exit: null, dividend: null, dividendTax: null, netReturn: null,
    }
    const simulation = {
      version: 1, sourceSha256: createHash('sha256').update(base).digest('hex'),
      terms: { engine: 'RQAlpha', version: '6.5.0', budget: 10000, slippageBp: 5, commissionBp: 2.5, minimumCommission: 5 },
      outcomes: { '2026-11-19/000591': { 2: pending, 3: pending } },
    }
    await writeFile(simulationFile, JSON.stringify(simulation))
    expect((await dispatchBridgeRequest(bridge, 'GET', '/reports/replay', new URLSearchParams())).payload).toEqual({
      available: true, replay: { ...replay, simulation: { available: true, terms: simulation.terms },
        signals: [{ ...signal, executions: { 2: pending, 3: pending } }] },
    })
    const oldMissing = { ...pending, status: 'buyRejected', reason: '无日线或停牌', entry: null, quantity: null }
    await writeFile(simulationFile, JSON.stringify({ ...simulation,
      outcomes: { '2026-11-19/000591': { 2: oldMissing, 3: oldMissing } } }))
    const restored = await dispatchBridgeRequest(bridge, 'GET', '/reports/replay', new URLSearchParams())
    expect(restored.payload).toMatchObject({ replay: { signals: [{ executions: {
      2: { status: 'quoteMissing', netReturn: null }, 3: { status: 'quoteMissing', netReturn: null },
    } }] } })
    await writeFile(simulationFile, JSON.stringify({ ...simulation, sourceSha256: 'different' }))
    expect((await dispatchBridgeRequest(bridge, 'GET', '/reports/replay', new URLSearchParams())).payload).toEqual({
      available: true, replay: { ...replay, simulation: { available: false } },
    })
  } finally {
    if (previous === undefined) delete process.env.DSH_TRADING_REPORT_DIR
    else process.env.DSH_TRADING_REPORT_DIR = previous
    await rm(dir, { recursive: true, force: true })
  }
})

it('用户重复点击补跑时共用同一次执行，关闭面板后仍可读取结果', async () => {
  // Given 日报脚本尚在运行。
  const previous = process.env.DSH_TRADING_REPORT_DIR
  const dir = await mkdtemp(join(tmpdir(), 'report-job-'))
  process.env.DSH_TRADING_REPORT_DIR = dir
  let finish!: (value: string) => void
  const output = new Promise<string>(resolve => { finish = resolve })
  const commands: (readonly string[])[] = []
  const runner = createZtTdxRunner({ skillDir: dir, exec: async (_file, args) => { commands.push(args); return output } })
  const bridge = new TradingBridge(createBridgeHost({ legacy: () => undefined, tdxFormula: runner }))
  try {
    // When 两次点击后重新查询。
    for (const method of ['POST', 'POST', 'GET']) {
      expect((await dispatchBridgeRequest(bridge, method, '/reports/regenerate', new URLSearchParams())).payload).toEqual({state:'running'})
    }
    finish(JSON.stringify({state:'skipped', reason:'周末休市'}))
    // Then 后台只启动一次当天的报告脚本，且保留跳过原因。
    await expect.poll(() => bridge.reportGenerationStatus()).toEqual({state:'skipped', reason:'周末休市'})
    expect(commands).toEqual([['-m','modules.cli','report','--regenerate-today','--out',dir]])
  } finally {
    if (previous === undefined) delete process.env.DSH_TRADING_REPORT_DIR
    else process.env.DSH_TRADING_REPORT_DIR = previous
    await rm(dir, { recursive:true, force:true })
  }
})

it('用户能看到三公式净收益、追加的日报和补齐的历史成交，重复日期被拒绝', async () => {
  // Given 独立的回放目录含基准数据，历史信号尚未走完退出周期。
  const dir = await mkdtemp(join(tmpdir(), 'formulas-replay-'))
  const previous = process.env.DSH_TRADING_REPORT_DIR
  process.env.DSH_TRADING_REPORT_DIR = dir
  const bridge = new TradingBridge(createBridgeHost({ legacy: () => undefined }))
  const session = (i: number) => new Date(Date.UTC(2025, 11, 1 + i)).toISOString().slice(0, 10)
  const sessions = Array.from({ length: 250 }, (_, i) => session(i))
  const signal = { date: session(249), code: '600900.SH', name: '长江电力',
    industry: '电力', daysAbove: 0, crossDate: null, formulas: ['金砖共振'], returns: { 2: null, 3: null } }
  const checks = Object.fromEntries(['B1选股', '金砖共振', '金砖修正'].map(name => [name, { kind: 'unavailable' }]))
  const snapshot = JSON.stringify({ version: 1, sessions, universeSize: 1, signals: [signal], checks })
  const sourceSha256 = createHash('sha256').update(snapshot).digest('hex')
  const term = { engine: 'RQAlpha', version: '6.5.0', budget: 10000, commissionBp: 2.5, slippageBp: 5, minimumCommission: 5 }
  const pending = { status: 'pending', reason: '待到期', quantity: null, plannedExit: null,
    entry: null, exit: null, netReturn: null, dividend: null, dividendTax: null }
  const key = `${signal.date}/${signal.code}`
  try {
    const root = join(dir, 'replay')
    await mkdir(root)
    await writeFile(join(root, 'formula-250.json'), snapshot)
    await writeFile(join(root, 'formula-250-rqalpha.json'), JSON.stringify({
      version: 1, sourceSha256, terms: term, outcomes: { [key]: { 2: pending, 3: pending } },
    }))
    const filled = { ...pending, status: 'filled', reason: '', quantity: 100, plannedExit: session(251),
      entry: { date: session(250), price: 10, fees: 5 }, exit: { date: session(251), price: 11, fees: 6 },
      netReturn: (1094 / 1005 - 1) * 100, dividend: 0, dividendTax: 0 }
    const archived = { ...signal, date: session(251), daysAbove: null, reportStatus: 'kept', reportReason: '',
      executions: { 2: pending, 3: pending } }
    const day = { date: archived.date, signals: [archived] }
    const filename = join(root, 'formula-daily.json')
    const extension = { version: 1, sourceSha256, quoteSessions: [session(250), session(251)],
      days: [{ date: session(250), signals: [] }, day],
      updates: { [key]: { 2: { execution: filled, rawReturn: 10 } } } }
    const params = new URLSearchParams({ dataset: 'formulas' })
    // When 日报有一个零信号日和一个入选日，旧信号收盘完成。
    await writeFile(filename, JSON.stringify(extension))
    const current = await dispatchBridgeRequest(bridge, 'GET', '/reports/replay', params)
    // Then 保留零信号日，补齐旧行且新报告仅追加一次。
    expect(current.payload).toMatchObject({
      available: true, replay: { sessions: [...sessions, session(250), session(251)], importedThrough: session(251),
        simulation: { available: true, terms: term },
        signals: [{ ...signal, returns: { 2: 10, 3: null }, executions: { 2: filled, 3: pending } }, archived] },
    })
    await writeFile(filename, JSON.stringify({ ...extension, days: [day, day] }))
    expect((await dispatchBridgeRequest(bridge, 'GET', '/reports/replay', params)).payload).toMatchObject({
      available: true, replay: { dailyArchiveNotice: 'invalid', sessions, signals: [{ ...signal, executions: { 2: pending, 3: pending } }] },
    })
    const unverified = { ...pending, status: 'quoteMissing', reason: '缺少个股日线，等待补齐', plannedExit: session(251) }
    await writeFile(join(root, 'formula-daily-v2.json'), JSON.stringify({ ...extension, version: 2,
      updates: { [key]: { 2: { execution: unverified, rawReturn: null } } } }))
    expect((await dispatchBridgeRequest(bridge, 'GET', '/reports/replay', params)).payload).toMatchObject({
      available: true, replay: { sessions: [...sessions, session(250), session(251)],
        signals: [{ ...signal, executions: { 2: unverified, 3: pending } }, archived] },
    })
  } finally {
    if (previous === undefined) delete process.env.DSH_TRADING_REPORT_DIR
    else process.env.DSH_TRADING_REPORT_DIR = previous
    await rm(dir, { recursive: true, force: true })
  }
})

describe('每日报告读取', () => {
  it('用户查看日报时能区分已归档日期和最近成功发布日', async () => {
    // Given 日报目录与已应用的选股状态放在同一个隔离工作区。
    const dir = await mkdtemp(join(tmpdir(), 'reports-'))
    const previous = process.env.DSH_TRADING_REPORT_DIR
    // home-guard-allow: 读取归档与发布状态仅使用本次测试创建的临时目录。
    const previousHome = process.env.DSH_HOME
    try {
      process.env.DSH_HOME = dir
      const bridge = new TradingBridge(createBridgeHost({ legacy: () => undefined }))
      process.env.DSH_TRADING_REPORT_DIR = join(dir, 'missing')
      expect((await dispatchBridgeRequest(bridge, 'GET', '/reports', new URLSearchParams())).payload).toMatchObject({ available: false })

      await mkdir(join(dir, 'data'), { recursive: true })
      await writeFile(join(dir, 'data', '2026-11-03.json'), JSON.stringify({ date: '2026-11-03', picks: [] }))
      await writeFile(join(dir, 'data', '2026-11-04.json'), JSON.stringify({ date: '2026-11-04', picks: [{ code: '600795' }] }))
      await writeFile(join(dir, 'data', 'notes.json'), '{}')
      await writeFile(join(dir, 'report-picks-state.json'), JSON.stringify({ appliedDate: '2026-11-03', addedRows: [] }))
      process.env.DSH_TRADING_REPORT_DIR = dir

      // When 用户列出归档并读取指定日期。
      const days = await dispatchBridgeRequest(bridge, 'GET', '/reports', new URLSearchParams())
      // Then 日报可以比已发布名单更新，缺失或无效的日期分别报告。
      expect(days.payload).toEqual({ available: true, days: ['2026-11-04', '2026-11-03'], lastPublished: '2026-11-03' })
      const day = await dispatchBridgeRequest(bridge, 'GET', '/reports/day', new URLSearchParams({ date: '2026-11-04' }))
      expect(day.payload).toMatchObject({ available: true, date: '2026-11-04', report: { picks: [{ code: '600795' }] } })
      const absent = await dispatchBridgeRequest(bridge, 'GET', '/reports/day', new URLSearchParams({ date: '2026-11-05' }))
      expect(absent.payload).toMatchObject({ available: false })
      await expect(dispatchBridgeRequest(bridge, 'GET', '/reports/day', new URLSearchParams({ date: '../secret' }))).rejects.toMatchObject({ status: 400 })
    } finally {
      if (previousHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previousHome
      if (previous === undefined) delete process.env.DSH_TRADING_REPORT_DIR
      else process.env.DSH_TRADING_REPORT_DIR = previous
      await rm(dir, { recursive: true, force: true })
    }
  })
})
