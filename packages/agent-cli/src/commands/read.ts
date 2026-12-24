import { runnerHealth } from '../runner/health.js';
import { z } from 'zod';
import { register, type Context } from '../core/router.js';
import { loadConfig, setConfigOverrides, type Config } from '../core/config.js';
import { hlInfo } from '../core/http.js';
import { pollDeposits } from '../funding/status.js';
import { parseUsdc } from '../funding/amounts.js';
import { paperDataNetwork } from '../core/mode.js';
import { PaperStore } from '../paper/store.js';
import {
  paperAccountState,
  paperData,
  paperOpenOrders,
} from '../paper/services.js';
import { AgentCliError } from '../errors/index.js';
import { mapHyperliquidError } from '../errors/mappers.js';
export interface AccountState {
  marginSummary: {
    accountValue: string;
    totalMarginUsed: string;
    totalNtlPos: string;
  };
  withdrawable: string;
  assetPositions: {
    position: {
      coin: string;
      szi: string;
      entryPx: string | null;
      unrealizedPnl: string;
      liquidationPx: string | null;
      leverage: { type: string; value: number };
    };
  }[];
}
export interface OpenOrder {
  coin: string;
  oid: number;
  cloid?: string;
  sz: string;
  limitPx: string;
  side: 'A' | 'B';
  reduceOnly?: boolean;
  isTrigger?: boolean;
  triggerPx?: string;
  triggerCondition?: string;
  orderType?: string;
  tif?: 'Gtc' | 'Ioc' | 'Alo';
}
export function accountBalance(state: AccountState) {
  if (
    !state ||
    typeof state !== 'object' ||
    !state.marginSummary ||
    typeof state.marginSummary !== 'object' ||
    typeof state.marginSummary.accountValue !== 'string' ||
    typeof state.marginSummary.totalMarginUsed !== 'string' ||
    typeof state.withdrawable !== 'string'
  )
    throw new AgentCliError('UPSTREAM_ERROR', 'Invalid account state');
  let accountValueUnits: bigint;
  try {
    accountValueUnits = parseUsdc(state.marginSummary.accountValue, 18) / 10n ** 10n;
  } catch {
    throw new AgentCliError('UPSTREAM_ERROR', 'Invalid account state');
  }
  return {
    accountValue: state.marginSummary.accountValue,
    accountValueUnits: accountValueUnits.toString(),
    withdrawable: state.withdrawable,
    marginUsed: state.marginSummary.totalMarginUsed,
  };
}
export function positions(state: AccountState) {
  if (!state || typeof state !== 'object' || !Array.isArray(state.assetPositions))
    throw new AgentCliError('UPSTREAM_ERROR', 'Invalid account positions');
  return state.assetPositions.map((entry) => {
    const p =
      entry && typeof entry === 'object' ? entry.position : undefined;
    if (
      !p ||
      typeof p !== 'object' ||
      typeof p.coin !== 'string' ||
      typeof p.szi !== 'string' ||
      !p.leverage ||
      typeof p.leverage !== 'object'
    )
      throw new AgentCliError('UPSTREAM_ERROR', 'Invalid account positions');
    return {
      coin: p.coin,
      size: p.szi,
      entryPrice: p.entryPx,
      unrealizedPnl: p.unrealizedPnl,
      liquidationPrice: p.liquidationPx,
      leverage: String(p.leverage.value),
      marginMode: p.leverage.type,
    };
  });
}
export function expiryStatus(config: Config, now = Date.now()) {
  if (!Number.isFinite(now))
    throw new AgentCliError('CONFIG_INVALID', 'Invalid clock timestamp');
  const days =
    config.agentExpiry === undefined
      ? null
      : Math.max(0, (config.agentExpiry - now) / 86400000);
  return {
    expiry: config.agentExpiry ?? null,
    daysRemaining: days === null ? null : String(days),
    warnings:
      days === null
        ? []
        : config.expiryWarningDays
            .filter((threshold) => days <= threshold)
            .map((threshold) => `Agent expires within ${threshold} days`),
  };
}
export async function paperRead(name: string, startingBalance = 10_000) {
  const store = new PaperStore(undefined, startingBalance);
  if (name === 'orders') return paperOpenOrders(await store.load());
  const data = paperData();
  const [state, marks, runner] = await Promise.all([
    store.load(),
    data.marks(),
    name === 'status' ? runnerHealth('paper') : Promise.resolve(null),
  ]);
  const coins = [...new Set(state.positions.map((p) => p.coin))];
  const leverages = await Promise.all(
    coins.map((coin) => data.maxLeverageOf(coin)),
  );
  const resolved = new Map<string, number>(
    coins.map((coin, index) => [coin, leverages[index]]),
  );
  const maxLeverageOf = (coin: string) => resolved.get(coin)!;
  const account = paperAccountState(state, marks, maxLeverageOf);
  if (name === 'balance') return accountBalance(account);
  if (name === 'positions') return positions(account);
  return {
    balance: accountBalance(account),
    positions: positions(account),
    mode: 'paper' as const,
    dataNetwork: paperDataNetwork,
    paper: {
      startingBalance: state.startingBalance,
      realizedPnl: state.realizedPnl,
      feesPaid: state.feesPaid,
      fundingPaid: state.fundingPaid,
      openOrders: state.orders.length,
      liquidations: state.liquidations,
    },
    deposits: [],
    runner,
  };
}
export async function readCommand(name: string, config: Config) {
  if (config.mode === 'paper')
    return paperRead(name, config.paper.startingBalance);
  if (!config.masterAddress)
    throw new AgentCliError('AGENT_NOT_APPROVED', 'Initialize master address');
  try {
    if (name === 'orders')
      return (
        await hlInfo<OpenOrder[]>(config.network, 'frontendOpenOrders', {
          user: config.masterAddress,
        })
      ).map((order) =>
        Object.fromEntries(
          Object.entries(order).map(([key, value]) => [
            key,
            typeof value === 'number' ? String(value) : value,
          ]),
        ),
      );
    if (name === 'balance' || name === 'positions') {
      const state = await hlInfo<AccountState>(
        config.network,
        'clearinghouseState',
        { user: config.masterAddress },
      );
      return name === 'balance' ? accountBalance(state) : positions(state);
    }
    const [state, agents, maxBuilderFee, runner] = await Promise.all([
      hlInfo<AccountState>(config.network, 'clearinghouseState', {
        user: config.masterAddress,
      }),
      hlInfo<{ address: string; validUntil: number }[]>(
        config.network,
        'extraAgents',
        { user: config.masterAddress },
      ),
      config.builder.fee > 0 && config.builder.address
        ? hlInfo<number>(config.network, 'maxBuilderFee', {
            user: config.masterAddress,
            builder: config.builder.address,
          })
        : Promise.resolve(0),
      runnerHealth(),
    ]);
    const deposits = await pollDeposits(config.network, config.masterAddress);
    return {
      balance: accountBalance(state),
      positions: positions(state),
      agent: {
        address: config.agentAddress,
        approved:
          Array.isArray(agents) &&
          agents.some(
            (a) =>
              a &&
              typeof a === 'object' &&
              typeof a.address === 'string' &&
              a.address.toLowerCase() === config.agentAddress?.toLowerCase(),
          ),
        revoked: config.revoked,
        ...expiryStatus(config),
      },
      deposits: deposits.map((d) => ({ id: d.id, state: d.state })),
      approvedMaxBuilderFee: String(maxBuilderFee),
      runner,
    };
  } catch (error) {
    throw mapHyperliquidError(error);
  }
}
export async function commandConfig(context: Context) {
  const config = await loadConfig(context.configPath);
  if (context.network) config.network = context.network;
  if (context.paper !== undefined)
    config.mode = context.paper ? 'paper' : 'live';
  setConfigOverrides(config, {
    network: context.network,
    mode: context.paper === undefined ? undefined : config.mode,
  });
  return config;
}
for (const name of ['status', 'balance', 'positions', 'orders'])
  register(name, {
    description: `Read account ${name}`,
    schema: z.object({
      offset: z.number().int().nonnegative().default(0),
      limit: z.number().int().min(1).max(1000).default(200),
    }),
    execute: async (input, context) => {
      const result = await readCommand(name, await commandConfig(context));
      return Array.isArray(result)
        ? result.slice(
            input.offset as number,
            (input.offset as number) + (input.limit as number),
          )
        : result;
    },
  });
