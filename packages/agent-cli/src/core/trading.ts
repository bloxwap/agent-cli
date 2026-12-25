import { currentRequestContext } from './request-context.js';
import { executionScope } from './operations.js';
import { join } from 'node:path';
import { parseUsdc, formatUsdc } from '../funding/amounts.js';
import { decisionAudit } from './audit.js';
import { assertAgentValid } from '../wallet/expiry.js';
import { activeRunner } from '../runner/lifecycle.js';
import {
  stateDir,
  accountLockPath,
  refreshConfig,
  assertApprovalIdentity,
  type Config,
} from './config.js';
import type { ExchangeAdapter, Signer } from './hlclient.js';
import type { Market } from './meta.js';
import { nextNonce } from './nonce.js';
import { hlInfo } from './http.js';
import { type AccountState, type OpenOrder } from '../commands/read.js';
import { AgentCliError } from '../errors/index.js';
import { assertDepositsSettled } from '../funding/status.js';
import { assertTradeAction } from '../wallet/policy.js';
import { mapHyperliquidError } from '../errors/mappers.js';
import { evaluateRisk, type RiskIntent } from './risk.js';
import { Logger } from './logger.js';
import { paperDir } from './mode.js';
import { withFileLock } from './lock.js';
export interface TradingServices {
  exchange: ExchangeAdapter;
  market: (coin: string) => Promise<Market>;
  state: () => Promise<AccountState>;
  orders: () => Promise<OpenOrder[]>;
  mids: () => Promise<Record<string, string>>;
  dailyLoss?: () => Promise<string>;
  assetLeverage: (coin: string) => Promise<number>;
  orderByCloid: (cloid: string) => Promise<unknown | null>;
  riskSnapshot?: (
    coin: string,
    needsDailyLoss: boolean,
  ) => Promise<{
    state: AccountState;
    orders: OpenOrder[];
    leverage: number;
    dailyLoss: string;
  }>;
}
export async function tradingServices(
  config: Config,
  options: { signerOverride?: Signer; allowRevokedRunner?: boolean } = {},
): Promise<TradingServices> {
  if (!options.allowRevokedRunner && activeRunner?.config.revoked)
    throw new AgentCliError(
      'AGENT_NOT_APPROVED',
      'Runner agent was revoked; rotate or restart the runner before trading',
    );
  if (
    !options.allowRevokedRunner &&
    activeRunner &&
    (activeRunner.config.network !== config.network ||
      activeRunner.config.masterAddress?.toLowerCase() !==
        config.masterAddress?.toLowerCase() ||
      activeRunner.config.mode !== config.mode ||
      (activeRunner.signer &&
        activeRunner.signer.address.toLowerCase() !==
          config.agentAddress?.toLowerCase()))
  )
    throw new AgentCliError(
      'CONFIG_INVALID',
      'Runner signer belongs to a different approval identity; restart the runner',
    );
  const signer =
    options.signerOverride ??
    activeRunner?.signer ??
    (await (await import('../wallet/signer.js')).openSigner(config));
  const { createClients } = await import('./hlclient.js');
  const clients = createClients(config.network, signer, () =>
    nextNonce(signer.address),
  );
  return {
    exchange: clients.exchange!,
    market: (coin) => clients.meta.lookup(coin),
    state: () =>
      hlInfo(config.network, 'clearinghouseState', {
        user: config.masterAddress,
      }),
    orders: () =>
      hlInfo(config.network, 'frontendOpenOrders', {
        user: config.masterAddress,
      }),
    mids: () => hlInfo(config.network, 'allMids'),
    dailyLoss: async () =>
      dailyLossFromPortfolio(
        await hlInfo(config.network, 'portfolio', {
          user: config.masterAddress,
        }),
      ),
    assetLeverage: (coin) => accountLeverage(config, coin),
    orderByCloid: (cloid) => lookupOrderByCloid(config, cloid),
  };
}
export function assertApprovedNetwork(config: Config) {
  if (config.mode === 'paper') return;
  if (!config.approvedNetwork)
    throw new AgentCliError(
      'CONFIG_INVALID',
      'Agent approval is not bound to a network; run init again on the intended network',
    );
  if (config.network !== config.approvedNetwork)
    throw new AgentCliError(
      'CONFIG_INVALID',
      'Network does not match the approved network',
      { network: config.network, approvedNetwork: config.approvedNetwork },
    );
}
export async function assertCanTrade(
  config: Config,
  options: { reduceOnly?: boolean; cancel?: boolean } = {},
) {
  if (config.mode === 'paper') return; // simulation: no approval, deposit or session gate
  if (config.revoked || !config.approved || !config.masterAddress)
    throw new AgentCliError('AGENT_NOT_APPROVED', 'Agent approval required');
  assertApprovalIdentity(config);
  assertAgentValid(config);
  assertApprovedNetwork(config);
  if (!options.reduceOnly && !options.cancel)
    await assertDepositsSettled(config.network, config.masterAddress);
}
export const tradeLockPath = accountLockPath;
export function withTradeLock<T>(config: Config, operation: () => Promise<T>) {
  return withFileLock(tradeLockPath(config), async () => {
    await refreshConfig(config);
    const scope = currentRequestContext()?.scope;
    if (scope && scope !== (await executionScope(config)))
      throw new AgentCliError(
        'CONFIG_INVALID',
        'Execution account or paper session changed while the action was pending',
      );
    return operation();
  });
}
export function assertLiveMode(config: Config, command: string) {
  if (config.mode === 'paper')
    throw new AgentCliError(
      'CONFIG_INVALID',
      `${command} requires live mode; paper mode never signs or moves funds`,
    );
}
export async function servicesForMode(
  config: Config,
): Promise<TradingServices> {
  if (config.mode === 'paper') {
    const [{ PaperStore }, { paperTradingServices }] = await Promise.all([
      import('../paper/store.js'),
      import('../paper/services.js'),
    ]);
    return paperTradingServices(
      config,
      new PaperStore(undefined, config.paper.startingBalance),
    );
  }
  return tradingServices(config);
}
export async function checkRisk(
  config: Config,
  intent: RiskIntent,
  services: TradingServices,
  ignoreOid?: number,
) {
  const needsDailyLoss =
    config.limits.dailyLoss !== undefined && !intent.reduceOnly;
  let market: Market;
  let state: AccountState;
  let orders: OpenOrder[];
  let leverage: number;
  let mids: Record<string, string>;
  let loss: string;
  if (services.riskSnapshot) {
    const [resolvedMarket, resolvedMids, snapshot] = await Promise.all([
      services.market(intent.coin),
      services.mids(),
      services.riskSnapshot(intent.coin, needsDailyLoss),
    ]);
    market = resolvedMarket;
    mids = resolvedMids;
    state = snapshot.state;
    orders = snapshot.orders;
    leverage = requireLeverage(snapshot.leverage, intent.coin);
    loss = snapshot.dailyLoss;
  } else {
    [market, state, orders, leverage, mids, loss] = await Promise.all([
      services.market(intent.coin),
      services.state(),
      services.orders(),
      accountLeverageFrom(services, intent.coin),
      services.mids(),
      needsDailyLoss ? requiredDailyLoss(services) : Promise.resolve('0'),
    ]);
  }
  const mid = mids[intent.coin];
  const midUnits = mid ? parseUsdc(mid, 18) : 0n;
  if (!mid || midUnits <= 0n)
    throw new AgentCliError(
      'POLICY_REJECTED',
      'Current market valuation unavailable',
    );
  const priceUnits = parseUsdc(intent.price, 18);
  let valuationPrice = midUnits > priceUnits ? mid : intent.price;
  let valuationUnits = midUnits > priceUnits ? midUnits : priceUnits;
  if (intent.triggerPrice) {
    const triggerUnits = parseUsdc(intent.triggerPrice, 18);
    if (triggerUnits > valuationUnits) {
      valuationUnits = triggerUnits;
      valuationPrice = intent.triggerPrice;
    }
  }
  const position = (Array.isArray(state?.assetPositions)
    ? state.assetPositions
    : []
  ).find((p) => p?.position?.coin === intent.coin)?.position;
  let openOrders = 0;
  let buys = 0n;
  let sells = 0n;
  for (const order of Array.isArray(orders) ? orders : []) {
    if (!order || typeof order !== 'object') continue;
    if (order.oid === ignoreOid) continue;
    openOrders++;
    if (order.coin !== intent.coin || order.reduceOnly) continue;
    const limitUnits = parseUsdc(order.limitPx, 18);
    if (limitUnits > valuationUnits) {
      valuationUnits = limitUnits;
      valuationPrice = order.limitPx;
    }
    if (order.triggerPx) {
      const triggerUnits = parseUsdc(order.triggerPx, 18);
      if (triggerUnits > valuationUnits) {
        valuationUnits = triggerUnits;
        valuationPrice = order.triggerPx;
      }
    }
    const orderSz = parseUsdc(order.sz, 18);
    if (orderSz < 0n)
      throw new AgentCliError('UPSTREAM_ERROR', 'Negative open order size');
    if (order.side === 'B') buys += orderSz;
    else if (order.side === 'A') sells += orderSz;
  }
  intent = { ...intent, leverage, valuationPrice };
  try {
    return evaluateRisk(config, intent, {
      positionSize: position?.szi ?? '0',
      dailyLoss: loss,
      openOrders,
      marketMaxLeverage: market.maxLeverage,
      pendingBuySize: formatUsdc(buys, 18),
      pendingSellSize: formatUsdc(sells, 18),
    });
  } catch (error) {
    const logger = new Logger({
      level: config.logLevel,
      directory: join(config.mode === 'paper' ? paperDir() : stateDir(), 'logs'),
    });
    logger.log('warn', 'Risk rejected', {
      error: mapHyperliquidError(error).toJSON(),
    });
    await logger.flush();
    throw error;
  }
}
function detailRecord(details: unknown): Record<string, unknown> {
  return details && typeof details === 'object' && !Array.isArray(details)
    ? { ...(details as Record<string, unknown>) }
    : {};
}
export function asUnknownMutation(error: unknown, cloid?: string) {
  const mapped = mapHyperliquidError(error);
  const details: Record<string, unknown> = {
    ...detailRecord(mapped.details),
    ...(cloid ? { cloid } : {}),
  };
  if (mapped.code !== 'NETWORK_ERROR' && details.outcome !== 'unknown')
    return new AgentCliError(
      mapped.code,
      mapped.message,
      details,
      mapped.retryable,
    );
  return new AgentCliError(
    'NETWORK_ERROR',
    mapped.message,
    { ...details, outcome: 'unknown' },
    false,
  );
}
export async function exchangeAction(
  action: string,
  operation: () => Promise<unknown>,
  cloid?: string,
) {
  assertTradeAction(action);
  await decisionAudit({ allowed: true, action });
  try {
    const response = await operation();
    if (!response || typeof response !== 'object' || Array.isArray(response))
      throw new AgentCliError('UPSTREAM_ERROR', 'Invalid exchange response');
    const data = response as {
      status?: string;
      response?: { data?: { statuses?: unknown[] } };
    };
    if (data.status === 'err') throw mapHyperliquidError(response);
    const rawStatuses = data.response?.data?.statuses;
    const statuses = Array.isArray(rawStatuses) ? rawStatuses : [];
    for (const [index, status] of statuses.entries())
      if (status && typeof status === 'object' && 'error' in status) {
        const mapped = mapHyperliquidError((status as { error: string }).error);
        throw new AgentCliError(
          mapped.code,
          mapped.message,
          {
            ...detailRecord(mapped.details),
            outcome: statuses.length > 1 ? 'partial' : 'rejected',
            failedIndex: index,
            statuses,
            response,
          },
          false,
        );
      }
    return response;
  } catch (error) {
    const upstream = error as { response?: unknown; name?: string };
    if (upstream?.name === 'ApiRequestError' && upstream.response) {
      const mapped = mapHyperliquidError(error);
      const statuses = (
        upstream.response as { response?: { data?: { statuses?: unknown[] } } }
      ).response?.data?.statuses;
      throw new AgentCliError(
        mapped.code,
        mapped.message,
        {
          ...detailRecord(mapped.details),
          outcome: statuses && statuses.length > 1 ? 'partial' : 'rejected',
          response: upstream.response,
          statuses,
        },
        false,
      );
    }
    throw asUnknownMutation(error, cloid);
  }
}
async function accountLeverage(config: Config, coin: string) {
  if (!config.masterAddress)
    throw new AgentCliError('POLICY_REJECTED', 'Account leverage unavailable', {
      limit: 'maxLeverage',
      coin,
    });
  const data = await hlInfo<{ leverage?: { value?: unknown } }>(
    config.network,
    'activeAssetData',
    { user: config.masterAddress, coin },
  );
  return requireLeverage(data?.leverage?.value, coin);
}
async function lookupOrderByCloid(config: Config, cloid: string) {
  if (!config.masterAddress)
    throw new AgentCliError('AGENT_NOT_APPROVED', 'Master address required');
  const status = await hlInfo<{ status?: string; order?: unknown }>(
    config.network,
    'orderStatus',
    { user: config.masterAddress, oid: cloid },
  );
  if (!status || status.status === 'unknownOid') return null;
  return {
    status: 'ok',
    response: { type: 'order', data: { statuses: [status.order ?? status] } },
  };
}
function requireLeverage(value: unknown, coin: string) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1)
    throw new AgentCliError('POLICY_REJECTED', 'Account leverage unavailable', {
      limit: 'maxLeverage',
      coin,
      actual: value ?? null,
    });
  return value;
}
async function accountLeverageFrom(services: TradingServices, coin: string) {
  if (!services.assetLeverage)
    throw new AgentCliError('POLICY_REJECTED', 'Account leverage unavailable', {
      limit: 'maxLeverage',
      coin,
    });
  try {
    return requireLeverage(await services.assetLeverage(coin), coin);
  } catch (error) {
    if (error instanceof AgentCliError) throw error;
    throw new AgentCliError('POLICY_REJECTED', 'Account leverage unavailable', {
      limit: 'maxLeverage',
      coin,
    });
  }
}

export function dailyLossFromPortfolio(
  portfolio: [string, { pnlHistory: [number, string][] }][],
  now = Date.now(),
) {
  if (!Number.isFinite(now) || !Array.isArray(portfolio))
    throw new AgentCliError(
      'POLICY_REJECTED',
      'Daily loss history unavailable',
    );
  const dayEntry = portfolio.find(
    (entry) => Array.isArray(entry) && entry[0] === 'day',
  );
  const dayData = dayEntry?.[1];
  const history =
    dayData && typeof dayData === 'object' && Array.isArray(dayData.pnlHistory)
      ? dayData.pnlHistory
      : undefined;
  if (!history?.length)
    throw new AgentCliError(
      'POLICY_REJECTED',
      'Daily loss history unavailable',
    );
  const midnight = new Date(now);
  midnight.setUTCHours(0, 0, 0, 0);
  const midnightMs = midnight.getTime();
  if (
    history.some(
      (entry, index) =>
        !Array.isArray(entry) ||
        entry.length < 2 ||
        typeof entry[0] !== 'number' ||
        !Number.isSafeInteger(entry[0]) ||
        typeof entry[1] !== 'string' ||
        entry[0] > now ||
        (index > 0 && entry[0] <= history[index - 1][0]),
    )
  )
    throw new AgentCliError(
      'POLICY_REJECTED',
      'Daily loss history is stale, unordered or missing the UTC-day baseline',
    );
  const last = history.at(-1)!;
  let initial: [number, string] | undefined;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i][0] <= midnightMs) {
      initial = history[i];
      break;
    }
  }
  if (
    !initial ||
    midnightMs - initial[0] > 60 * 60_000 ||
    now - last[0] > 5 * 60_000
  )
    throw new AgentCliError(
      'POLICY_REJECTED',
      'Daily loss history is stale, unordered or missing the UTC-day baseline',
    );
  let pnl: bigint;
  try {
    pnl = parseUsdc(last[1], 8) - parseUsdc(initial[1], 8);
  } catch {
    throw new AgentCliError(
      'POLICY_REJECTED',
      'Daily loss history contains invalid numeric values',
    );
  }
  return formatUsdc(pnl < 0n ? -pnl : 0n, 8);
}
export async function requiredDailyLoss(services: TradingServices) {
  if (!services.dailyLoss)
    throw new AgentCliError('POLICY_REJECTED', 'Daily loss check unavailable');
  return services.dailyLoss();
}
