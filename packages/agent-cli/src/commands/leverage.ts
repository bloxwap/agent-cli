import { reconcilePendingOrders } from '../core/operations.js';
import { z } from 'zod';
import { register } from '../core/router.js';
import { commandConfig } from './read.js';
import type { Config } from '../core/config.js';
import {
  assertCanTrade,
  servicesForMode,
  exchangeAction,
  requiredDailyLoss,
  withTradeLock,
  type TradingServices,
} from '../core/trading.js';
import { parseUsdc, decimalNumber } from '../funding/amounts.js';
import { AgentCliError } from '../errors/index.js';
export const leverageSchema = z.object({
  coin: z.string(),
  leverage: z.number().int().positive(),
  mode: z.enum(['cross', 'isolated']).default('cross'),
  intent: z.string().optional(),
});
export async function setLeverage(
  config: Config,
  input: z.infer<typeof leverageSchema>,
  services?: TradingServices,
) {
  return withTradeLock(config, async () => {
    await assertCanTrade(config);
    const clients = services ?? (await servicesForMode(config));
    await reconcilePendingOrders(config, clients.orderByCloid);
    if (
      config.allowedMarkets.length &&
      !config.allowedMarkets.includes(input.coin)
    )
      throw new AgentCliError(
        'POLICY_REJECTED',
        'Leverage or market exceeds configured limits',
      );
    const [market, loss] = await Promise.all([
      clients.market(input.coin),
      config.limits.dailyLoss !== undefined
        ? requiredDailyLoss(clients)
        : Promise.resolve(undefined),
    ]);
    if (
      !Number.isInteger(market.maxLeverage) ||
      market.maxLeverage < 1 ||
      (config.limits.maxLeverage !== undefined &&
        !Number.isFinite(config.limits.maxLeverage)) ||
      input.leverage >
        Math.min(market.maxLeverage, config.limits.maxLeverage ?? Infinity)
    )
      throw new AgentCliError(
        'POLICY_REJECTED',
        'Leverage or market exceeds configured limits',
      );
    if (config.limits.dailyLoss !== undefined) {
      const lossUnits = parseUsdc(loss!, 18);
      if (
        lossUnits < 0n ||
        !Number.isFinite(config.limits.dailyLoss) ||
        lossUnits > parseUsdc(decimalNumber(config.limits.dailyLoss), 18)
      )
        throw new AgentCliError('POLICY_REJECTED', 'Daily loss cap exceeded');
    }
    return exchangeAction('updateLeverage', () =>
      clients.exchange.updateLeverage({
        asset: market.asset,
        isCross: input.mode === 'cross',
        leverage: input.leverage,
      }),
    );
  });
}
register('leverage', {
  description: 'Set market leverage and cross/isolated margin mode',
  schema: leverageSchema,
  execute: async (input, context) =>
    setLeverage(
      await commandConfig(context),
      input as z.infer<typeof leverageSchema>,
    ),
});
