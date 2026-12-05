/** @vitest-environment jsdom */
import { fireEvent, render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { MarketLocaleKey } from '../src/client/contract.ts'
import { HoldingsPanel } from '../src/client/HoldingsPanel.tsx'
import { writeTradeMode } from '../src/client/trade-mode-store.ts'

describe('live order and fill query coverage', () => {
  it('用户打开委托和成交时看到 A 股查询缺失，仍可读取其他市场的成交记录', async () => {
    // Given 连接器支持美股成交，但不支持 A 股委托及成交查询。
    const original = globalThis.fetch
    globalThis.fetch = async input => {
      const url = new URL(String(input), 'http://localhost')
      const market = url.searchParams.get('market')
      if (url.pathname.endsWith('/orders') || url.pathname.endsWith('/fills')) {
        if (market === 'cn') return Response.json({ ok: false, code: 'TRADING_NOT_IMPLEMENTED' })
        const fills = market === 'us' ? [{ id: 'fill', symbol: 'AAPL', side: 'buy', price: 10, amount: 2, timestamp: 1 }] : []
        return Response.json({ ok: true, orders: [], fills })
      }
      return new Response(null, { status: 404 })
    }
    writeTradeMode('live')
    const t = (key: MarketLocaleKey, params?: Record<string, unknown>) =>
      key + (typeof params?.markets === 'string' ? ' ' + params.markets : '')
    const view = render(<HoldingsPanel t={t} onClose={() => {}} />)
    try {
      // When 切到委托，再切到成交。
      fireEvent.click(view.getByRole('tab', { name: 'trade.tab.orders' }))
      // Then 缺数据的市场有名称，同时显示其他市场的有效记录。
      expect(await view.findByText('trade.queryUnavailableMarkets tab.cn')).toBeTruthy()
      expect(view.queryByText('trade.empty')).toBeNull()
      fireEvent.click(view.getByRole('tab', { name: 'trade.tab.fills' }))
      expect(await view.findByText('AAPL')).toBeTruthy()
      expect(view.getByText('trade.queryUnavailableMarkets tab.cn')).toBeTruthy()
    } finally {
      view.unmount()
      writeTradeMode('paper')
      globalThis.fetch = original
    }
  })
})
