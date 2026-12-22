import { reconcilePendingOrders } from '../core/operations.js';
import { z } from 'zod';
import { register } from '../core/router.js';
import { commandConfig } from './read.js';
import type { Config } from '../core/config.js';
import {
  assertCanTrade,
  servicesForMode,
  checkRisk,
  exchangeAction,
  withTradeLock,
  type TradingServices,
} from '../core/trading.js';
import { roundSize, roundPrice, type Market } from '../core/meta.js';
import { AgentCliError } from '../errors/index.js';
const modification = z.object({
  oid: z.number().int().positive().optional(),
  cloid: z
    .string()
    .regex(/^0x[0-9a-fA-F]{32}$/)
    .optional(),
  size: z.string().optional(),
  price: z.string().optional(),
});
export const modifySchema = modification.extend({
  modifications: z.array(modification).min(1).max(100).optional(),
  intent: z.string().optional(),
});
export async function modifyOrders(
  config: Config,
  input: z.infer<typeof modifySchema>,
  services?: TradingServices,
) {
  return withTradeLock(config, () => modifyLocked(config, input, services));
}
async function modifyLocked(
  config: Config,
  input: z.infer<typeof modifySchema>,
  services?: TradingServices,
) {
  const clients = services ?? (await servicesForMode(config));
  const orders = await clients.orders();
  const staged = [...orders];
  const byOid = new Map<number, { order: (typeof orders)[number]; index: number }>();
  const byCloid = new Map<
    string,
    { order: (typeof orders)[number]; index: number }
  >();
  for (let i = 0; i < orders.length; i++) {
    const order = orders[i];
    byOid.set(order.oid, { order, index: i });
    if (order.cloid) byCloid.set(order.cloid, { order, index: i });
  }
  const requests = input.modifications ?? [input];
  const matched = requests.map((request) => {
    if (!request.oid && !request.cloid)
      throw new AgentCliError('CONFIG_INVALID', 'Specify oid or cloid');
    const entry = request.oid
      ? byOid.get(request.oid)
      : byCloid.get(request.cloid!);
    if (!entry)
      throw new AgentCliError('ORDER_NOT_FOUND', 'Resting order absent');
    return entry;
  });
  await assertCanTrade(config, {
    reduceOnly:
      matched.length > 0 && matched.every((entry) => entry.order.reduceOnly),
  });
  if (matched.some((entry) => !entry.order.reduceOnly))
    await reconcilePendingOrders(config, clients.orderByCloid);
  // Batch modifies hold withTradeLock; memoize account/market snapshots once per batch.
  let statePromise: ReturnType<TradingServices['state']> | undefined;
  let midsPromise: ReturnType<TradingServices['mids']> | undefined;
  let dailyLossPromise: Promise<string> | undefined;
  const marketCache = new Map<string, Promise<Market>>();
  const leverageCache = new Map<string, Promise<number>>();
  const stagedServices: TradingServices = {
    ...clients,
    orders: async () => staged,
    state: () => (statePromise ??= clients.state()),
    mids: () => (midsPromise ??= clients.mids()),
    dailyLoss: clients.dailyLoss
      ? () => (dailyLossPromise ??= clients.dailyLoss!())
      : undefined,
    market: (coin) => {
      let promise = marketCache.get(coin);
      if (!promise) {
        promise = clients.market(coin);
        marketCache.set(coin, promise);
      }
      return promise;
    },
    assetLeverage: (coin) => {
      let promise = leverageCache.get(coin);
      if (!promise) {
        promise = clients.assetLeverage(coin);
        leverageCache.set(coin, promise);
      }
      return promise;
    },
  };
  const modifies: Record<string, unknown>[] = [];
  for (const [requestIndex, request] of requests.entries()) {
    const { order: original, index } = matched[requestIndex];
    if (
      original.isTrigger &&
      (!original.triggerPx ||
        !/take profit|stop/i.test(original.orderType ?? ''))
    )
      throw new AgentCliError(
        'UPSTREAM_ERROR',
        'Trigger order metadata incomplete',
      );
    const market = await stagedServices.market(original.coin);
    const size = roundSize(request.size ?? original.sz, market.szDecimals);
    const price = roundPrice(
      request.price ?? original.limitPx,
      market.szDecimals,
    );
    const triggerIsMarket =
      Boolean(original.isTrigger) && /market/i.test(original.orderType!);
    if (original.isTrigger && triggerIsMarket && !original.reduceOnly)
      throw new AgentCliError(
        'POLICY_REJECTED',
        'Market trigger orders must be reduceOnly',
        { limit: 'reduceOnly' },
      );
    const triggerPrice = original.isTrigger
      ? roundPrice(original.triggerPx!, market.szDecimals)
      : undefined;
    await checkRisk(
      config,
      {
        coin: original.coin,
        size,
        price,
        triggerPrice,
        side: original.side === 'B' ? 'buy' : 'sell',
        leverage: 1,
        reduceOnly: original.reduceOnly,
      },
      stagedServices,
      original.oid,
    );
    staged[index] = { ...original, sz: size, limitPx: price };
    modifies.push({
      oid: request.cloid ?? original.oid,
      order: {
        a: market.asset,
        b: original.side === 'B',
        p: price,
        s: size,
        r: original.reduceOnly ?? false,
        t: original.isTrigger
          ? {
              trigger: {
                triggerPx: triggerPrice!,
                isMarket: triggerIsMarket,
                tpsl: /take profit/i.test(original.orderType!) ? 'tp' : 'sl',
              },
            }
          : { limit: { tif: original.tif ?? 'Gtc' } },
        ...(original.cloid ? { c: original.cloid } : {}),
      },
    });
  }
  return exchangeAction('batchModify', () =>
    clients.exchange.batchModify({ modifies }),
  );
}
register('modify', {
  description: 'Modify price/size of single or batch resting orders',
  schema: modifySchema,
  execute: async (input, context) =>
    modifyOrders(
      await commandConfig(context),
      input as z.infer<typeof modifySchema>,
    ),
});
