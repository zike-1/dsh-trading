import { describe, expect, it } from 'vitest'
import { isUnsupportedIntervalError } from '../src/client/QuoteStage.tsx'

describe('周期不可用时自动切回日K', () => {
  it('用户在港股上点分钟周期：腾讯公开接口不支持时识别出来（之后切回日K、改写记忆）', () => {
    // Given 2026-11-07 用户遇到的原样报错
    const message = 'TRADING_UNSUPPORTED_INTERVAL: Tencent klines: Hong Kong market (HKEX) does not support minute intervals (5m) via public endpoint'
    // Then 识别为「周期不可用」，其它错误不受影响
    expect(isUnsupportedIntervalError(message)).toBe(true)
    expect(isUnsupportedIntervalError('TRADING_EXCHANGE_ERROR: timeout')).toBe(false)
  })
})
