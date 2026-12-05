/**
 * 每日选股报告 → 自选分组（2026-11-03，离线）：用真实 TradingBridge + 内存 store，
 * 验证建组、加入（物化行）、移出时只删报告自己建的行、文件没变不重复同步。
 */
import { mkdtemp, readFile, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { TradingBridge, createBridgeHost } from '../src/bridge.ts'
import { checkReportPicks, parseReportPicks, planGroupSync } from '../src/report-picks.ts'

vi.stubGlobal('fetch', vi.fn(async () => {
  throw new Error('report-picks.test must not hit network')
}))

const makeBridge = () => new TradingBridge(createBridgeHost({ legacy: () => undefined }))

async function tempFiles() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'report-picks-'))
  return { file: path.join(dir, 'report-picks.json'), stateFile: path.join(dir, 'report-picks-state.json') }
}

const writePicks = (file: string, date: string, symbols: string[]) =>
  writeFile(file, JSON.stringify({ date, group: '今日选股', picks: symbols.map(symbol => ({ symbol, name: `名${symbol}` })) }), 'utf8')

async function groupMembers(bridge: TradingBridge, name: string): Promise<string[]> {
  const group = (await bridge.watchlistGroups()).groups.find(g => g.name === name)
  if (group === undefined) return []
  const rows = (await bridge.watchlistRows()).watchlists.cn ?? []
  return rows.filter(r => r.groups?.includes(group.id)).map(r => r.symbol).sort()
}

describe('report picks → watchlist group', () => {
  it('用户导入今日选股时整份拒绝含非法代码的名单', () => {
    // Given 一份混有非法代码的报告，以及一份有效但没有指定组名的报告。
    const invalid = { date: '2026-11-03', picks: [{ symbol: '002541.SZ' }, {}] }
    // When 读取有效名单。
    const parsed = parseReportPicks(JSON.stringify({ date: '2026-11-03', picks: [{ symbol: '002541.SZ', name: '鸿路钢构' }] }))
    // Then 只接受完整名单，采用约定的分组名。
    expect(() => parseReportPicks(JSON.stringify(invalid))).toThrow('invalid symbol')
    expect(parsed).toEqual({ date: '2026-11-03', group: '今日选股', picks: [{ symbol: '002541.SZ', name: '鸿路钢构' }] })
  })

  it('移出时只删报告自己建的、且不在其它分组的行', () => {
    const rows = [
      { symbol: '600001.SH', groups: ['pick'] },
      { symbol: '600002.SH', groups: ['pick', 'hold'] },
      { symbol: '600003.SH', groups: ['pick'] },
      { symbol: '600004.SH', groups: ['pick'] },
      { symbol: '600036.SH' },
    ]
    expect(planGroupSync(['600004.SH', '002541.SZ'], rows, 'pick', new Set(['600001.SH', '600002.SH']))).toEqual({
      add: ['002541.SZ'],
      keep: ['600004.SH'],
      remove: [
        { symbol: '600001.SH', dropRow: true },
        { symbol: '600002.SH', dropRow: false },
        { symbol: '600003.SH', dropRow: false },
      ],
    })
  })

  it('用户同步多日选股时保留个人自选并阻止旧日报覆盖新名单', async () => {
    // Given 空的日报目录和用户自己的自选股票。
    const bridge = makeBridge()
    const { file, stateFile } = await tempFiles()
    let changes = 0
    const options = { bridge, file, stateFile, onChanged: () => { changes++ } }

    expect(await checkReportPicks(options)).toBeUndefined() // 还没有报告文件

    // When 新日报收录原有自选及一只新股票。
    await bridge.addWatchlistRow({ market: 'cn', symbol: '600036.SH', name: '招商银行' })
    await writePicks(file, '2026-11-03', ['002541.SZ', '600036.SH'])
    await utimes(file, new Date('2026-11-03'), new Date('2026-11-03'))
    const first = await checkReportPicks(options)
    // Then 首次同步物化自选，重复读取不写入，后续仅应用同日或更新的报告。
    expect(first).toMatchObject({ applied: true, added: ['002541.SZ', '600036.SH'], removed: [] })
    expect(await groupMembers(bridge, '今日选股')).toEqual(['002541.SZ', '600036.SH'])
    expect(changes).toBe(1)
    expect(JSON.parse(await readFile(stateFile, 'utf8')).addedRows).toEqual(['002541.SZ'])

    expect(await checkReportPicks(options)).toBeUndefined() // mtime 没变

    await writePicks(file, '2026-11-04', ['600558.SH'])
    await utimes(file, new Date('2026-11-04'), new Date('2026-11-04'))
    const second = await checkReportPicks(options)
    expect(second).toMatchObject({ applied: true, added: ['600558.SH'] })
    expect(second?.removed.slice().sort()).toEqual(['002541.SZ', '600036.SH'])
    expect(await groupMembers(bridge, '今日选股')).toEqual(['600558.SH'])
    const symbols = ((await bridge.watchlistRows()).watchlists.cn ?? []).map(r => r.symbol)
    expect(symbols).not.toContain('002541.SZ') // 报告建的行删掉
    expect(symbols).toContain('600036.SH') // 用户自己的行保留
    await writePicks(file, '2026-11-03', ['002541.SZ'])
    await utimes(file, new Date('2026-11-05'), new Date('2026-11-05'))
    expect(await checkReportPicks(options)).toMatchObject({ applied: false, error: expect.stringContaining('older report') })
    expect(await groupMembers(bridge, '今日选股')).toEqual(['600558.SH'])
  })

  it('文件坏了返回错误、不改状态，修好后照常同步', async () => {
    const bridge = makeBridge()
    const { file, stateFile } = await tempFiles()
    await writeFile(file, '{bad json', 'utf8')
    const bad = await checkReportPicks({ bridge, file, stateFile })
    expect(bad?.applied).toBe(false)
    await new Promise(resolve => setTimeout(resolve, 20))
    await writePicks(file, '2026-11-03', ['002541.SZ'])
    expect(await checkReportPicks({ bridge, file, stateFile })).toMatchObject({ applied: true, added: ['002541.SZ'] })
  })
})
