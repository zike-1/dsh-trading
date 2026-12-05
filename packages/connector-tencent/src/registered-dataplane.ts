import type { Context } from '@deepseek-ai/cordis'
import { apply as applyDataplane, type Config } from './dataplane.ts'

export { Config } from './dataplane.ts'
export const inject = ['tradingMarketDataRegistry']

/** The bundled host rows wait for the router before registering their market service. */
export function apply(ctx: Context, config: Config): void {
  applyDataplane(ctx, config)
}
