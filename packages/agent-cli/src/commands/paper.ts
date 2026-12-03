import { z } from 'zod';
import { register } from '../core/router.js';
import { loadConfig, type Config } from '../core/config.js';
import { paperDataNetwork } from '../core/mode.js';
import { PaperStore } from '../paper/store.js';
import {
  paperAccountState,
  paperData,
  type PaperData,
} from '../paper/services.js';
import { accountEquity, rolloverDay } from '../paper/simulator.js';
import { formatUsdc, parseUsdc } from '../funding/amounts.js';
import { AgentCliError } from '../errors/index.js';
export async function paperSummary(
  store: PaperStore,
  data: PaperData = paperData(),
) {
  const [loaded, marks] = await Promise.all([store.load(), data.marks()]);
  const now = Date.now();
  const midnight = Math.floor(now / 86_400_000) * 86_400_000;
  const state =
    loaded.dayStartAt < midnight
      ? await store.update((s) => {
          rolloverDay(s, marks, now);
          return structuredClone(s);
        })
      : loaded;
  const coins = [...new Set(state.positions.map((p) => p.coin))];
  const leverages = await Promise.all(
    coins.map((coin) => data.maxLeverageOf(coin)),
  );
  const resolved = new Map<string, number>(
    coins.map((coin, index) => [coin, leverages[index]]),
  );
  const equity = accountEquity(state, marks);
  const account = paperAccountState(
    state,
    marks,
    (coin) => resolved.get(coin) ?? 1,
  );
  const unrealized = account.assetPositions.reduce(
    (sum, p) => sum + parseUsdc(p.position.unrealizedPnl, 18),
    0n,
  );
  return {
    paper: true,
    mode: 'paper' as const,
    dataNetwork: paperDataNetwork,
    startingBalance: state.startingBalance,
    balance: state.balance,
    equity: formatUsdc(equity, 18),
    netPnl: formatUsdc(equity - parseUsdc(state.startingBalance, 18), 18),
    realizedPnl: state.realizedPnl,
    unrealizedPnl: formatUsdc(unrealized, 18),
    feesPaid: state.feesPaid,
    fundingPaid: state.fundingPaid,
    trades: state.nextTid - 1,
    liquidations: state.liquidations,
    openOrders: state.orders.length,
    positions: account.assetPositions.map(({ position: p }) => ({
      coin: p.coin,
      size: p.szi,
      entryPrice: p.entryPx,
      markPrice: marks[p.coin] ?? null,
      unrealizedPnl: p.unrealizedPnl,
      liquidationPrice: p.liquidationPx,
      leverage: String(p.leverage.value),
      marginMode: p.leverage.type,
    })),
  };
}
register('paper', {
  description: 'Reset or summarize the local paper trading account',
  schema: z.object({
    args: z.array(z.string()).default([]),
    yes: z.boolean().default(false),
    balance: z.number().positive().optional(),
  }),
  execute: async (input, context) => {
    const [action = 'summary'] = input.args as string[];
    const config: Config = await loadConfig(context.configPath);
    if (context.paper !== undefined)
      config.mode = context.paper ? 'paper' : 'live';
    const store = new PaperStore(undefined, config.paper.startingBalance);
    if (action === 'reset') {
      if (!input.yes)
        throw new AgentCliError(
          'CONFIG_INVALID',
          'paper reset clears all paper state; re-run with --yes to confirm',
        );
      const starting =
        (input.balance as number | undefined) ?? config.paper.startingBalance;
      await store.reset(starting);
      return {
        paper: true,
        mode: 'paper' as const,
        reset: true,
        startingBalance: String(starting),
      };
    }
    if (action !== 'summary')
      throw new AgentCliError(
        'CONFIG_INVALID',
        'Use paper summary or paper reset',
      );
    return paperSummary(store);
  },
});
