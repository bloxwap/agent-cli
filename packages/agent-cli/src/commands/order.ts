import { parseUsdc, formatUsdc } from '../funding/amounts.js';
import { z } from 'zod';
import { register } from '../core/router.js';
import { commandConfig } from './read.js';
import { type Config } from '../core/config.js';
import { roundSize, roundPrice } from '../core/meta.js';
import { approvedBuilder, builderRate } from '../core/builder.js';
import {
  assertCanTrade,
  servicesForMode,
  checkRisk,
  exchangeAction,
  withTradeLock,
  type TradingServices,
} from '../core/trading.js';
import { AgentCliError } from '../errors/index.js';
import {
  bindOrderIdentity,
  updateOrderRecord,
  reconcilePendingOrders,
  unknownOrder,
  rejectedOrder,
} from '../core/operations.js';
import { newCloid } from '../core/idempotency.js';
export const orderSchema = z.object({
  coin: z.string(),
  side: z.enum(['buy', 'sell']),
  size: z.string(),
  price: z.string().optional(),
  type: z.enum(['limit', 'market', 'tp', 'sl']).default('limit'),
  tif: z.enum(['Gtc', 'Ioc', 'Alo']).default('Gtc'),
  reduceOnly: z.boolean().default(false),
  cloid: z
    .string()
    .regex(/^0x[0-9a-fA-F]{32}$/)
    .optional(),
  triggerPrice: z.string().optional(),
  slippage: z.number().min(0).max(0.1).default(0.01),
  intent: z.string().optional(),
});
type OrderInput = z.infer<typeof orderSchema>;
export async function prepareOrder(
  config: Config,
  input: OrderInput,
  services: TradingServices,
) {
  let price = input.price;
  const needsMid =
    input.type === 'market' ||
    ((input.type === 'tp' || input.type === 'sl') && !price);
  const [market, prefetchedMids] = needsMid
    ? await Promise.all([services.market(input.coin), services.mids()])
    : [await services.market(input.coin), undefined];
  const size = roundSize(input.size, market.szDecimals);
  if (needsMid) {
    const mid = prefetchedMids![input.coin];
    if (!mid) throw new AgentCliError('UNKNOWN_MARKET', 'Missing market price');
    price = boundedMarketPrice(
      mid,
      input.slippage,
      input.side,
      market.szDecimals,
    );
  }
  if (!price) throw new AgentCliError('INVALID_PRICE', 'Provide limit price');
  price = roundPrice(price, market.szDecimals);
  const isTrigger = input.type === 'tp' || input.type === 'sl';
  let triggerPrice: string | undefined;
  if (isTrigger) {
    if (!input.triggerPrice)
      throw new AgentCliError('INVALID_PRICE', 'Trigger price required');
    if (!input.price && !input.reduceOnly)
      throw new AgentCliError(
        'POLICY_REJECTED',
        'Market trigger orders must be reduceOnly; provide a limit price for non-reduce-only trigger orders',
        { limit: 'reduceOnly', type: input.type },
      );
    triggerPrice = roundPrice(input.triggerPrice, market.szDecimals);
  }
  const riskServices: TradingServices = {
    ...services,
    market: async (coin) =>
      coin === input.coin ? market : services.market(coin),
    ...(prefetchedMids ? { mids: async () => prefetchedMids } : {}),
  };
  await checkRisk(
    config,
    {
      coin: input.coin,
      size,
      price,
      triggerPrice,
      side: input.side,
      leverage: 1,
      reduceOnly: input.reduceOnly,
    },
    riskServices,
  );
  const type: unknown = isTrigger
    ? {
        trigger: {
          isMarket: !input.price,
          triggerPx: triggerPrice!,
          tpsl: input.type,
        },
      }
    : {
        limit: { tif: input.type === 'market' ? 'Ioc' : input.tif },
      };
  return {
    a: market.asset,
    b: input.side === 'buy',
    p: price,
    s: size,
    r: input.reduceOnly,
    t: type,
    c: input.cloid,
  };
}
function annotate(error: unknown, cloid: string): AgentCliError {
  if (error instanceof AgentCliError) {
    const details =
      error.details &&
      typeof error.details === 'object' &&
      !Array.isArray(error.details)
        ? { ...(error.details as Record<string, unknown>), cloid }
        : { cloid };
    return new AgentCliError(
      error.code,
      error.message,
      details,
      error.retryable,
    );
  }
  return new AgentCliError(
    'INTERNAL',
    error instanceof Error ? error.message : String(error),
    { cloid },
  );
}
export async function placeOrder(
  config: Config,
  input: OrderInput,
  services?: TradingServices,
) {
  const cloid = input.cloid?.toLowerCase() ?? newCloid();
  const orderInput = { ...input, cloid };
  try {
    return await withTradeLock(config, async () => {
      await assertCanTrade(config, { reduceOnly: orderInput.reduceOnly });
      const clients = services ?? (await servicesForMode(config));
      const record = await bindOrderIdentity(config, orderInput);
      if (record.state === 'rejected') throw rejectedOrder(record);
      if (record.state === 'complete')
        return {
          result: record.result,
          builderFeeRate: builderRate(config),
          builderAddress: config.builder.address,
          cloid,
          idempotent: true,
        };
      const existing = await clients.orderByCloid(cloid);
      if (record.state === 'submitting' && !existing)
        throw unknownOrder(record);
      if (existing) {
        // A known local binding is required; an unrelated exchange order must
        // not be silently adopted as the outcome of this request.
        if (record.state === 'prepared')
          throw new AgentCliError(
            'CONFIG_INVALID',
            'Cloid already exists on the exchange without a submitted local request',
            { cloid },
          );
        record.state = 'complete';
        record.result = existing;
        await updateOrderRecord(record);
        return {
          result: existing,
          builderFeeRate: builderRate(config),
          builderAddress: config.builder.address,
          cloid,
          idempotent: true,
        };
      }
      const [builder] = await Promise.all([
        config.builder.fee === 0
          ? Promise.resolve(undefined)
          : config.mode === 'paper'
            ? Promise.resolve({
                b: config.builder.address.toLowerCase(),
                f: config.builder.fee,
              })
            : approvedBuilder(config),
        !orderInput.reduceOnly
          ? reconcilePendingOrders(config, clients.orderByCloid)
          : Promise.resolve(),
      ]);
      const order = await prepareOrder(config, orderInput, clients);
      record.state = 'submitting';
      await updateOrderRecord(record);
      let result: unknown;
      try {
        result = await exchangeAction(
          'order',
          () =>
            clients.exchange.order({
              orders: [order],
              grouping: 'na',
              ...(builder ? { builder } : {}),
            }),
          cloid,
        );
      } catch (error) {
        if (
          error instanceof AgentCliError &&
          error.code !== 'NETWORK_ERROR' &&
          !['accepted', 'unknown', 'partial'].includes(
            String(
              (error.details as { outcome?: unknown } | undefined)?.outcome,
            ),
          )
        ) {
          record.state = 'rejected';
          record.error = {
            code: error.code,
            message: error.message,
            details: error.details,
            retryable: error.retryable,
          };
          await updateOrderRecord(record);
        }
        throw error;
      }
      record.state = 'complete';
      record.result = result;
      try {
        await updateOrderRecord(record);
      } catch {
        throw new AgentCliError(
          'INTERNAL',
          'Order accepted but local outcome persistence failed',
          { outcome: 'accepted', cloid, result },
          false,
        );
      }
      return {
        result,
        builderFeeRate: builderRate(config),
        builderAddress: config.builder.address,
        cloid,
        idempotent: false,
      };
    });
  } catch (error) {
    throw annotate(error, cloid);
  }
}
register('order', {
  description: 'Place limit, IOC market or TP/SL order',
  schema: orderSchema,
  execute: async (input, context) =>
    placeOrder(await commandConfig(context), input as OrderInput),
});

function boundedMarketPrice(
  mid: string,
  slippage: number,
  side: 'buy' | 'sell',
  szDecimals: number,
) {
  if (!Number.isFinite(slippage) || slippage < 0 || slippage >= 1)
    throw new AgentCliError('CONFIG_INVALID', 'Invalid slippage');
  if (!Number.isInteger(szDecimals) || szDecimals < 0 || szDecimals > 6)
    throw new AgentCliError('CONFIG_INVALID', 'Invalid market precision');
  const units = parseUsdc(mid, 18);
  if (units <= 0n)
    throw new AgentCliError('INVALID_PRICE', 'Market price must be positive');
  const ratio = BigInt(Math.round(slippage * 1e9));
  const scale = 1_000_000_000n;
  const bound =
    side === 'buy'
      ? (units * (scale + ratio)) / scale
      : (units * (scale - ratio) + scale - 1n) / scale;
  if (bound <= 0n)
    throw new AgentCliError('INVALID_PRICE', 'Market price bound must be positive');
  const boundText = formatUsdc(bound, 18);
  if (side === 'buy') return roundPrice(boundText, szDecimals);
  const one = 10n ** 18n;
  if (bound >= 10_000n * one) {
    const ceilInt = ((bound + one - 1n) / one) * one;
    return roundPrice(formatUsdc(ceilInt, 18), szDecimals);
  }
  const maxDecimals = 6 - szDecimals;
  const minTick = 10n ** BigInt(18 - maxDecimals);
  if (bound <= minTick) return roundPrice(formatUsdc(minTick, 18), szDecimals);
  const rounded = roundPrice(boundText, szDecimals);
  const roundedUnits = parseUsdc(rounded, 18);
  if (roundedUnits >= bound) return rounded;
  const magnitude =
    bound >= one
      ? (bound / one).toString().length - 1
      : bound.toString().length - 19;
  const precision = Math.max(0, Math.min(maxDecimals, 4 - magnitude));
  const tick = 10n ** BigInt(18 - precision);
  return roundPrice(formatUsdc(roundedUnits + tick, 18), szDecimals);
}
