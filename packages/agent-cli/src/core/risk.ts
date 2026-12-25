import type { Config } from './config.js';
import { AgentCliError } from '../errors/index.js';
import { parseUsdc, decimalNumber } from '../funding/amounts.js';
export interface RiskIntent {
  coin: string;
  size: string;
  price: string;
  triggerPrice?: string;
  valuationPrice?: string;
  side: 'buy' | 'sell';
  leverage: number;
  reduceOnly?: boolean;
}
interface RiskState {
  positionSize: string;
  dailyLoss: string;
  openOrders: number;
  marketMaxLeverage: number;
  pendingBuySize?: string;
  pendingSellSize?: string;
}
const scale = 10n ** 18n;
const decimal = (value: string) => parseUsdc(value, 18);
const absolute = (value: bigint) => (value < 0n ? -value : value);
export function evaluateRisk(
  config: Config,
  intent: RiskIntent,
  state: RiskState,
) {
  const fail = (limit: string, actual: unknown, maximum: unknown): never => {
    throw new AgentCliError('POLICY_REJECTED', `Risk limit: ${limit}`, {
      limit,
      actual,
      maximum,
    });
  };
  if (
    config.allowedMarkets.length &&
    !config.allowedMarkets.includes(intent.coin)
  )
    fail('allowedMarkets', intent.coin, config.allowedMarkets);
  if (
    !Number.isInteger(state.marketMaxLeverage) ||
    state.marketMaxLeverage < 1
  )
    fail('maxLeverage', intent.leverage, state.marketMaxLeverage);
  const configuredMaxLeverage = config.limits.maxLeverage;
  const maxLeverage =
    configuredMaxLeverage === undefined
      ? state.marketMaxLeverage
      : Number.isFinite(configuredMaxLeverage)
        ? Math.min(configuredMaxLeverage, state.marketMaxLeverage)
        : Number.NaN;
  if (
    !Number.isInteger(intent.leverage) ||
    intent.leverage < 1 ||
    !Number.isFinite(maxLeverage) ||
    intent.leverage > maxLeverage
  )
    fail('maxLeverage', intent.leverage, maxLeverage);
  const size = decimal(intent.size),
    price = decimal(intent.price),
    triggerPrice = intent.triggerPrice ? decimal(intent.triggerPrice) : 0n;
  if (
    size <= 0n ||
    price <= 0n ||
    (intent.triggerPrice !== undefined && triggerPrice <= 0n)
  )
    fail('positive size/price', intent.size, intent.price);
  let valuation = decimal(intent.valuationPrice ?? intent.price);
  if (valuation <= 0n)
    fail(
      'positive size/price',
      intent.valuationPrice ?? intent.price,
      intent.price,
    );
  if (triggerPrice > valuation) valuation = triggerPrice;
  const notional = (size * valuation) / scale;
  const signed = intent.side === 'buy' ? size : -size;
  const position = decimal(state.positionSize);
  if (
    intent.reduceOnly &&
    (position === 0n ||
      (position > 0n && signed > 0n) ||
      (position < 0n && signed < 0n))
  )
    fail('reduceOnly', intent.side, state.positionSize);
  const effective = intent.reduceOnly
    ? (position > 0n ? 1n : -1n) *
      (absolute(position) -
        (size > absolute(position) ? absolute(position) : size))
    : position + signed;
  const buys = decimal(state.pendingBuySize ?? '0');
  const sells = decimal(state.pendingSellSize ?? '0');
  if (buys < 0n || sells < 0n)
    fail(
      'pendingSize',
      { pendingBuySize: state.pendingBuySize, pendingSellSize: state.pendingSellSize },
      'nonnegative',
    );
  const long = absolute(effective + buys),
    short = absolute(effective - sells);
  const projected = long > short ? long : short;
  const dailyLoss = decimal(state.dailyLoss);
  if (dailyLoss < 0n)
    fail('dailyLoss', state.dailyLoss, config.limits.dailyLoss ?? null);
  const comparisons: [string, bigint, number | undefined][] = [
    ['maxOrderSize', size, config.limits.maxOrderSize],
    ['maxNotional', notional, config.limits.maxNotional],
    [
      'maxPositionNotional',
      (projected * valuation) / scale,
      config.limits.maxPositionNotional,
    ],
    ['dailyLoss', dailyLoss, config.limits.dailyLoss],
  ];
  for (const [name, actual, maximum] of comparisons)
    if (
      maximum !== undefined &&
      (!Number.isFinite(maximum) || actual > decimal(decimalNumber(maximum)))
    )
      fail(name, actual.toString(), maximum);
  if (
    config.limits.maxOpenOrders !== undefined &&
    (!Number.isInteger(state.openOrders) ||
      state.openOrders < 0 ||
      !Number.isFinite(config.limits.maxOpenOrders) ||
      state.openOrders >= config.limits.maxOpenOrders)
  )
    fail('maxOpenOrders', state.openOrders, config.limits.maxOpenOrders);
  return { allowed: true, notional: notional.toString() };
}
