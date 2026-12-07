/**
 * 右侧策略结果联动面板测试：验证策略页点击「看K线」后右侧面板自动展开策略结果列表、
 * 支持点击其他股票及上下条快速切图、一键存为分组与返回策略页。
 *
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MarketLocaleKey } from '../src/client/contract.ts'
import { zh } from '../src/client/locales.ts'
import {
  publishStrategyResults,
  registerStrategyItemSelectHandler,
  resetScreenerResultsStore,
  screenerPanelStore,
  stageViewRequestStore,
} from '../src/client/screener-results-store.ts'

const net = vi.hoisted(() => ({
  created: [] as string[],
  members: [] as Array<[string, string]>,
}))

vi.mock('../src/client/api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/client/api.ts')>()
  return {
    ...actual,
    fetchTdxFormulas: async () => ({ available: true, formulas: [] }),
    createHostWatchlistGroup: async (name: string) => {
      net.created.push(name)
      return { ok: true, group: { id: 'g-strat', name, createdAt: 1 } }
    },
    fetchHostWatchlistGroups: async () => [],
    addHostWatchlistGroupMember: async (id: string, _market: string, symbol: string) => {
      net.members.push([id, symbol])
      return true
    },
  }
})

import { TdxScreenerPanel } from '../src/client/TdxScreenerPanel.tsx'

const t = (key: MarketLocaleKey, params?: Record<string, unknown>): string => {
  let tpl: string = zh[key] ?? key
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      tpl = tpl.replaceAll(`{${k}}`, String(v))
    }
  }
  return tpl
}

describe('右侧策略结果联动面板', () => {
  afterEach(() => {
    cleanup()
    resetScreenerResultsStore()
    net.created = []
    net.members = []
  })

  it('用户从策略页点击看K线后右侧自动展开选股结果并支持直接点选其他股票、下一条切换与返回策略页', async () => {
    // Given 注册了中栏切图处理器并由策略页发布了 3 只选股命中结果（默认聚焦第 1 只九阳股份）。
    const selected: Array<{ symbol: string; kind: string }> = []
    registerStrategyItemSelectHandler((item, kind) => {
      selected.push({ symbol: item.symbol, kind })
    })

    publishStrategyResults(
      {
        kind: 'screener',
        title: '知行双线多头站稳',
        groupName: '知行双线多头站稳',
        items: [
          { key: '002242.SZ', market: 'cn', symbol: '002242.SZ', name: '九阳股份', badge: '36.30', reason: '白线在黄线上', entryDate: '2026-12-07' },
          { key: '603259.SH', market: 'cn', symbol: '603259.SH', name: '药明康德', badge: '152.56', reason: '白线在黄线上', entryDate: '2026-12-07' },
          { key: '600519.SH', market: 'cn', symbol: '600519.SH', name: '贵州茅台', badge: '1532.88', reason: '白线在黄线上', entryDate: '2026-12-07' },
        ],
      },
      { openPanel: true, activeKey: '002242.SZ' },
    )

    expect(screenerPanelStore.getSnapshot()).toBe(true)

    // When 渲染右侧选股面板并点击「下一条 ›」与第三只股票，再点击「存为分组」与「返回策略页」。
    render(<TdxScreenerPanel t={t} onClose={() => {}} />)

    expect(screen.getByText('策略结果 (3)')).toBeTruthy()
    expect(screen.getByText('1 / 3')).toBeTruthy()

    fireEvent.click(screen.getByText('下一条 ›'))
    expect(selected).toEqual([{ symbol: '603259.SH', kind: 'screener' }])
    expect(screen.getByText('2 / 3')).toBeTruthy()

    fireEvent.click(screen.getByText('贵州茅台'))
    expect(selected).toEqual([
      { symbol: '603259.SH', kind: 'screener' },
      { symbol: '600519.SH', kind: 'screener' },
    ])
    expect(screen.getByText('3 / 3')).toBeTruthy()

    fireEvent.click(screen.getByText('存为分组'))
    await waitFor(() => {
      expect(net.created).toEqual(['知行双线多头站稳'])
    })
    expect(net.members).toEqual([
      ['g-strat', '002242.SZ'],
      ['g-strat', '603259.SH'],
      ['g-strat', '600519.SH'],
    ])

    fireEvent.click(screen.getByText('返回策略页'))
    expect(stageViewRequestStore.getSnapshot()?.view).toBe('strategy')
  })
})
