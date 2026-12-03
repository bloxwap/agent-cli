import { z } from 'zod';
import { register } from '../core/router.js';
import { commandConfig } from './read.js';
import type { Config } from '../core/config.js';
import {
  assertCanTrade,
  servicesForMode,
  exchangeAction,
  withTradeLock,
  type TradingServices,
} from '../core/trading.js';
import { AgentCliError } from '../errors/index.js';
export const cancelSchema = z.object({
  oid: z.number().int().positive().optional(),
  oids: z.array(z.number().int().positive()).optional(),
  cloid: z.string().optional(),
  cloids: z.array(z.string()).optional(),
  coin: z.string().optional(),
  all: z.boolean().default(false),
  intent: z.string().optional(),
});
export async function cancelOrders(
  config: Config,
  input: z.infer<typeof cancelSchema>,
  services?: TradingServices,
) {
  return withTradeLock(config, () => cancelLocked(config, input, services));
}
async function cancelLocked(
  config: Config,
  input: z.infer<typeof cancelSchema>,
  services?: TradingServices,
) {
  await assertCanTrade(config, { cancel: true });
  const oids = input.oids ?? (input.oid ? [input.oid] : []),
    cloids = input.cloids ?? (input.cloid ? [input.cloid] : []);
  if (!input.all && !input.coin && !oids.length && !cloids.length)
    throw new AgentCliError('CONFIG_INVALID', 'Select oid, cloid, coin or all');
  const clients = services ?? (await servicesForMode(config));
  const orders = await clients.orders();
  const orderOids = new Set<number>();
  const orderCloids = new Set<string>();
  for (const order of orders) {
    orderOids.add(order.oid);
    if (order.cloid) orderCloids.add(order.cloid);
  }
  for (const oid of oids)
    if (!orderOids.has(oid))
      throw new AgentCliError('ORDER_NOT_FOUND', `Order ${oid} absent`);
  for (const cloid of cloids)
    if (!orderCloids.has(cloid))
      throw new AgentCliError('ORDER_NOT_FOUND', `Order ${cloid} absent`);
  const oidSet = new Set(oids);
  const cloidSet = new Set(cloids);
  const selected = orders.filter(
    (o) =>
      (!input.coin || o.coin === input.coin) &&
      (input.all ||
        (input.coin && !oids.length && !cloids.length) ||
        oidSet.has(o.oid) ||
        (!!o.cloid && cloidSet.has(o.cloid))),
  );
  if (!selected.length) return { cancelled: [], result: null };
  const uniqueCoins = [...new Set(selected.map((o) => o.coin))];
  const assetByCoin = new Map<string, number>(
    await Promise.all(
      uniqueCoins.map(
        async (coin): Promise<[string, number]> => [
          coin,
          (await clients.market(coin)).asset,
        ],
      ),
    ),
  );
  const cancels = selected.map((o) => ({
    a: assetByCoin.get(o.coin)!,
    o: o.oid,
  }));
  return {
    cancelled: selected.map((o) => String(o.oid)),
    result: await exchangeAction('cancel', () =>
      clients.exchange.cancel({ cancels }),
    ),
  };
}
register('cancel', {
  description: 'Cancel by oid/cloid, coin or all',
  schema: cancelSchema,
  execute: async (input, context) =>
    cancelOrders(
      await commandConfig(context),
      input as z.infer<typeof cancelSchema>,
    ),
});
