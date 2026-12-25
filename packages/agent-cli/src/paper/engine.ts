import { stat } from 'node:fs/promises';
import { bbo } from '@bloxwap/hyperliquid/api/subscription/bbo';
import { l2Book } from '@bloxwap/hyperliquid/api/subscription/l2Book';
import { trades } from '@bloxwap/hyperliquid/api/subscription/trades';
import { WebSocketTransport } from '@bloxwap/hyperliquid/transport/websocket';
import { health } from '../runner/health.js';
import { AgentCliError, normalizeError } from '../errors/index.js';
import { parseUsdc } from '../funding/amounts.js';
import { PaperStore } from './store.js';
import {
  accrueFunding,
  rolloverDay,
  liquidate,
  matchOrders,
  type BookLevel,
  type PaperBook,
  type PaperState,
  type PaperTrade,
} from './simulator.js';
import { paperData, type PaperData } from './services.js';
import type { Runner } from '../runner/lifecycle.js';
interface IndexedBook extends PaperBook {
  bidPx: bigint[];
  askPx: bigint[];
}
interface CachedOrder {
  side: 'B' | 'A';
  limitPx: bigint;
  placedAt: number;
  isTrigger: boolean;
  triggerPx?: bigint;
  tpsl?: 'tp' | 'sl';
}
interface CachedState {
  fingerprint: string;
  dayStartAt: number;
  ordersByCoin: Map<string, CachedOrder[]>;
}
interface PendingMarket {
  marks: Record<string, string>;
  rates: Record<string, string>;
  at: number;
}
interface Backend {
  subscribe: (
    type: string,
    params: Record<string, unknown>,
    listener: (data: unknown) => void,
  ) => Promise<{ unsubscribe: () => Promise<void> }>;
  onState: (listener: (state: string) => void) => void;
  close: () => Promise<void>;
}
interface BookMessage {
  coin: string;
  time: number;
  side?: 'B' | 'A';
  levels: { px: string; sz: string; n?: number }[][];
}
interface TradeMessage {
  coin: string;
  px: string;
  side: 'B' | 'A';
  time?: number;
}
// Live-feed paper engine: fills resting orders from real mainnet l2Book/trades
// data, accrues funding and applies the liquidation approximation on a timer.
export class PaperEngine {
  state = 'connecting';
  lastMessage = Date.now();
  lastFill: number | null = null;
  private books = new Map<string, IndexedBook>();
  private bookTimes = new Map<string, number>();
  private stateCache?: CachedState;
  private pendingMarket?: PendingMarket;
  private persistTimer?: NodeJS.Timeout;
  private stopped = false;
  private stopping?: Promise<void>;
  private subscriptions: {
    coin: string;
    type: string;
    handle: { unsubscribe: () => Promise<void> };
  }[] = [];
  private queue = Promise.resolve();
  private timer?: NodeJS.Timeout;
  constructor(
    private runner: Runner,
    private store: PaperStore,
    private backend: Backend,
    private emit: (type: string, data: unknown) => Promise<void>,
    private data: PaperData = paperData(),
    private builderFee = runner.config.builder.fee,
    private persistDebounceMs = 250,
  ) {}
  async start() {
    this.runner.onShutdown(() => this.stop());
    this.store.setEmitter(this.emit);
    this.runner.subscriptions = this;
    try {
      this.backend.onState((state) => {
        if (this.stopped) return;
        const reconnect = this.state !== 'connecting' && state === 'connected';
        this.state = state;
        if (state !== 'connected') {
          this.books.clear();
          this.bookTimes.clear();
        }
        this.lastMessage = Date.now();
        if (reconnect)
          this.enqueue(async () => {
            await this.refreshSubscriptions();
            await this.emit('runner_state', { wsState: state, paper: true });
          });
      });
      await this.refreshSubscriptions();
      this.timer = setInterval(() => {
        this.enqueue(() => this.tick());
      }, 30_000);
      this.enqueue(() => this.tick());
    } catch (error) {
      await this.stop();
      throw error;
    }
  }
  private clearPersistTimer() {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
    }
  }
  private stop() {
    if (this.stopping) return this.stopping;
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.clearPersistTimer();
    return (this.stopping = (async () => {
      await this.queue.catch(() => {});
      await this.flushPendingMarket().catch(() => {});
      await Promise.allSettled(
        this.subscriptions.map((s) => s.handle.unsubscribe()),
      );
      this.subscriptions = [];
      await this.backend.close();
    })());
  }
  private async stateFingerprint(): Promise<string> {
    return stat(this.store.statePath)
      .then((s) => `${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`)
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return 'missing';
        throw error;
      });
  }
  private cacheState(fingerprint: string, state: PaperState) {
    const ordersByCoin = new Map<string, CachedOrder[]>();
    for (const order of state.orders) {
      let list = ordersByCoin.get(order.coin);
      if (!list) {
        list = [];
        ordersByCoin.set(order.coin, list);
      }
      list.push({
        side: order.side,
        limitPx: parseUsdc(order.limitPx, 18),
        placedAt: order.placedAt,
        isTrigger: Boolean(order.isTrigger),
        triggerPx: order.triggerPx ? parseUsdc(order.triggerPx, 18) : undefined,
        tpsl: order.tpsl,
      });
    }
    this.stateCache = {
      fingerprint,
      dayStartAt: state.dayStartAt,
      ordersByCoin,
    };
  }
  private scheduleMarketPersist(
    marks: Record<string, string>,
    rates: Record<string, string>,
    at: number,
  ) {
    this.pendingMarket = { marks, rates, at };
    if (!this.persistTimer && !this.stopped) {
      this.persistTimer = setTimeout(() => {
        this.persistTimer = undefined;
        this.enqueue(() => this.flushPendingMarket());
      }, this.persistDebounceMs);
      this.persistTimer.unref();
    }
  }
  private async flushPendingMarket() {
    const pending = this.pendingMarket;
    if (!pending) return;
    this.pendingMarket = undefined;
    this.clearPersistTimer();
    let updated!: PaperState;
    await this.store.update((state) => {
      rolloverDay(state, pending.marks, pending.at);
      accrueFunding(state, pending.rates, pending.marks, pending.at);
      state.marks = pending.marks;
      state.fundingRates = pending.rates;
      state.marketAt = pending.at;
      updated = state;
    });
    this.cacheState(await this.stateFingerprint(), updated);
  }
  private canAnyOrderMatch(
    coin: string,
    book: IndexedBook | null,
    trades: { px: string; time: number }[] | undefined,
    markPx: string | undefined,
    bookTime: number,
  ) {
    const orders = this.stateCache?.ordersByCoin.get(coin);
    if (!orders?.length) return false;
    const bestBid = book?.bidPx[0];
    const bestAsk = book?.askPx[0];
    const mark = markPx ? parseUsdc(markPx, 18) : undefined;
    const parsedTrades = trades?.map((t) => ({
      px: parseUsdc(t.px, 18),
      time: t.time,
    }));
    for (const order of orders) {
      if (order.isTrigger) {
        const triggerPx = order.triggerPx!;
        const hitsTrigger = (px: bigint) =>
          order.tpsl === 'tp'
            ? order.side === 'A'
              ? px >= triggerPx
              : px <= triggerPx
            : order.side === 'A'
              ? px <= triggerPx
              : px >= triggerPx;
        if (parsedTrades) {
          for (const trade of parsedTrades) {
            if (trade.time >= order.placedAt && hitsTrigger(trade.px))
              return true;
          }
        } else if (mark !== undefined && bookTime >= order.placedAt && hitsTrigger(mark)) {
          return true;
        }
        continue;
      }
      if (book && bookTime >= order.placedAt) {
        if (
          order.side === 'B'
            ? bestAsk !== undefined && bestAsk <= order.limitPx
            : bestBid !== undefined && bestBid >= order.limitPx
        )
          return true;
      }
      if (parsedTrades) {
        for (const trade of parsedTrades) {
          if (
            trade.time >= order.placedAt &&
            (order.side === 'B'
              ? trade.px <= order.limitPx
              : trade.px >= order.limitPx)
          )
            return true;
        }
      }
    }
    return false;
  }
  private enqueue(operation: () => Promise<void>) {
    this.queue = this.queue.then(operation).catch(async (error) => {
      await this.emit('error', normalizeError(error).toJSON());
    });
  }
  private async activeCoins(): Promise<string[]> {
    const state = await this.store.load();
    return [
      ...new Set([
        ...this.runner.config.allowedMarkets,
        ...state.orders.map((order) => order.coin),
        ...state.positions.map((position) => position.coin),
      ]),
    ];
  }
  async refreshSubscriptions() {
    const coins = await this.activeCoins();
    for (const subscription of [...this.subscriptions]) {
      if (!coins.includes(subscription.coin)) {
        await subscription.handle.unsubscribe();
        this.subscriptions = this.subscriptions.filter(
          (candidate) => candidate !== subscription,
        );
        this.books.delete(subscription.coin);
      }
    }
    for (const coin of coins) {
      for (const type of ['l2Book', 'trades', 'bbo']) {
        if (this.subscriptions.some((s) => s.coin === coin && s.type === type))
          continue;
        const handle = await this.backend.subscribe(
          type,
          { coin },
          (message) => {
            if (this.stopped) return;
            this.lastMessage = Date.now();
            this.enqueue(() => this.handleMessage(type, coin, message));
          },
        );
        this.subscriptions.push({ coin, type, handle });
      }
    }
  }
  private async handleMessage(type: string, coin: string, message: unknown) {
    if (!message || typeof message !== 'object')
      throw new AgentCliError(
        'UPSTREAM_ERROR',
        'Invalid paper market message',
      );
    if (type === 'trades') {
      const container = message as { trades?: unknown };
      let rawTrades: unknown[];
      if (Array.isArray(message)) rawTrades = message;
      else if (container.trades === undefined) rawTrades = [];
      else if (Array.isArray(container.trades)) rawTrades = container.trades;
      else
        throw new AgentCliError(
          'UPSTREAM_ERROR',
          'Invalid paper trade message',
        );
      const freshTrades: { px: string; time: number }[] = [];
      for (const entry of rawTrades) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry))
          throw new AgentCliError(
            'UPSTREAM_ERROR',
            'Invalid paper trade message',
          );
        const trade = entry as Partial<TradeMessage>;
        if (
          trade.coin === coin &&
          typeof trade.px === 'string' &&
          typeof trade.time === 'number' &&
          this.fresh(trade.time)
        ) {
          let parsedPx: bigint;
          try {
            parsedPx = parseUsdc(trade.px, 18);
          } catch {
            continue;
          }
          if (parsedPx > 0n)
            freshTrades.push({ px: trade.px, time: trade.time });
        }
      }
      if (freshTrades.length) await this.match(coin, freshTrades);
      return;
    }
    if (Array.isArray(message))
      throw new AgentCliError('UPSTREAM_ERROR', 'Invalid paper book message');
    const value = message as Partial<BookMessage> & {
      bbo?: ({ px: string; sz: string } | null)[];
    };
    if (
      value.coin !== coin ||
      typeof value.time !== 'number' ||
      !this.fresh(value.time) ||
      value.time < (this.bookTimes.get(coin) ?? 0)
    )
      return;
    if (type === 'bbo') {
      if (!Array.isArray(value.bbo) || value.bbo.length !== 2) return;
      this.applyBookMessage(coin, {
        coin,
        time: value.time,
        levels: [
          value.bbo[0] ? [value.bbo[0]] : [],
          value.bbo[1] ? [value.bbo[1]] : [],
        ],
      });
    } else this.applyBookMessage(coin, value as BookMessage);
    await this.match(coin);
  }
  private fresh(time: number) {
    return Number.isSafeInteger(time) && Math.abs(Date.now() - time) <= 5_000;
  }
  private buildSide(
    input: unknown,
    descending: boolean,
  ): { levels: BookLevel[]; prices: bigint[] } {
    if (!Array.isArray(input))
      throw new AgentCliError(
        'UPSTREAM_ERROR',
        'Invalid or unordered paper book',
      );
    const levels: BookLevel[] = [];
    const prices: bigint[] = [];
    let previous: bigint | undefined;
    for (const raw of input) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        throw new AgentCliError(
          'UPSTREAM_ERROR',
          'Invalid or unordered paper book',
        );
      const level = raw as { px?: unknown; sz?: unknown };
      if (typeof level.px !== 'string' || typeof level.sz !== 'string')
        throw new AgentCliError(
          'UPSTREAM_ERROR',
          'Invalid or unordered paper book',
        );
      let px: bigint;
      let sz: bigint;
      try {
        px = parseUsdc(level.px, 18);
        sz = parseUsdc(level.sz, 18);
      } catch {
        throw new AgentCliError(
          'UPSTREAM_ERROR',
          'Invalid or unordered paper book',
        );
      }
      if (
        px <= 0n ||
        sz < 0n ||
        (previous !== undefined &&
          (descending ? px > previous : px < previous))
      )
        throw new AgentCliError(
          'UPSTREAM_ERROR',
          'Invalid or unordered paper book',
        );
      previous = px;
      levels.push({ px: level.px, sz: level.sz });
      prices.push(px);
    }
    return { levels, prices };
  }
  private applyBookMessage(coin: string, message: BookMessage) {
    if (message.side) {
      if (
        (message.side !== 'B' && message.side !== 'A') ||
        !Array.isArray(message.levels) ||
        (message.levels[0] !== undefined && !Array.isArray(message.levels[0]))
      )
        throw new AgentCliError(
          'UPSTREAM_ERROR',
          'Invalid or unordered paper book',
        );
      const book = this.books.get(coin) ?? {
        bids: [],
        asks: [],
        bidPx: [],
        askPx: [],
      };
      const isBid = message.side === 'B';
      const levels = isBid ? book.bids : book.asks;
      const prices = isBid ? book.bidPx : book.askPx;
      for (const raw of message.levels[0] ?? []) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw))
          throw new AgentCliError(
            'UPSTREAM_ERROR',
            'Invalid or unordered paper book',
          );
        const level = raw as { px?: unknown; sz?: unknown };
        if (typeof level.px !== 'string' || typeof level.sz !== 'string')
          throw new AgentCliError(
            'UPSTREAM_ERROR',
            'Invalid or unordered paper book',
          );
        let px: bigint;
        let sz: bigint;
        try {
          px = parseUsdc(level.px, 18);
          sz = parseUsdc(level.sz, 18);
        } catch {
          throw new AgentCliError(
            'UPSTREAM_ERROR',
            'Invalid or unordered paper book',
          );
        }
        if (px <= 0n || sz < 0n)
          throw new AgentCliError(
            'UPSTREAM_ERROR',
            'Invalid or unordered paper book',
          );
        let lo = 0;
        let hi = prices.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (isBid ? prices[mid] > px : prices[mid] < px) lo = mid + 1;
          else hi = mid;
        }
        if (lo < prices.length && prices[lo] === px) {
          if (sz === 0n) {
            levels.splice(lo, 1);
            prices.splice(lo, 1);
          } else levels[lo].sz = level.sz;
        } else if (sz > 0n) {
          levels.splice(lo, 0, { px: level.px, sz: level.sz });
          prices.splice(lo, 0, px);
        }
      }
      this.books.set(coin, book);
      this.bookTimes.set(coin, message.time);
      return;
    }
    if (!Array.isArray(message.levels)) return;
    const bids = this.buildSide(message.levels[0] ?? [], true);
    const asks = this.buildSide(message.levels[1] ?? [], false);
    this.books.set(coin, {
      bids: bids.levels,
      asks: asks.levels,
      bidPx: bids.prices,
      askPx: asks.prices,
    });
    this.bookTimes.set(coin, message.time);
  }
  private async match(coin: string, trades?: { px: string; time: number }[]) {
    const bookTime = this.bookTimes.get(coin) ?? 0;
    const book = this.fresh(bookTime) ? (this.books.get(coin) ?? null) : null;
    const [marks, rates] = await Promise.all([
      this.data.marks(),
      this.data.fundingRates(),
    ]);
    const now = Date.now();
    const fp = await this.stateFingerprint();
    if (!this.stateCache || this.stateCache.fingerprint !== fp) {
      const loaded = await this.store.load();
      this.cacheState(await this.stateFingerprint(), loaded);
    }
    const midnight = Math.floor(now / 86_400_000) * 86_400_000;
    if (
      this.stateCache!.dayStartAt >= midnight &&
      !this.canAnyOrderMatch(coin, book, trades, marks[coin], bookTime)
    ) {
      this.scheduleMarketPersist(marks, rates, now);
      return;
    }
    this.pendingMarket = undefined;
    this.clearPersistTimer();
    let updated!: PaperState;
    const fills = await this.store.update((state) => {
      rolloverDay(state, marks, now);
      accrueFunding(state, rates, marks, now);
      state.marks = marks;
      state.fundingRates = rates;
      state.marketAt = now;
      const matchedFills: PaperTrade[] = [];
      if (trades) {
        for (const trade of trades) {
          const r = matchOrders(
            state,
            coin,
            {
              bestBid: book?.bids[0]?.px,
              bestAsk: book?.asks[0]?.px,
              lastTradePx: trade.px,
              markPx: marks[coin],
              time: trade.time,
              bookTime,
              tradeTime: trade.time,
            },
            book,
            this.builderFee,
            now,
          );
          matchedFills.push(...r.fills);
        }
      } else {
        const r = matchOrders(
          state,
          coin,
          {
            bestBid: book?.bids[0]?.px,
            bestAsk: book?.asks[0]?.px,
            markPx: marks[coin],
            time: bookTime,
            bookTime,
          },
          book,
          this.builderFee,
          now,
        );
        matchedFills.push(...r.fills);
      }
      updated = state;
      return matchedFills;
    });
    this.cacheState(await this.stateFingerprint(), updated);
    for (const fill of fills)
      this.lastFill = Math.max(this.lastFill ?? 0, fill.time);
  }
  async tick() {
    await this.refreshSubscriptions();
    const [marks, rates] = await Promise.all([
      this.data.marks(),
      this.data.fundingRates(),
    ]);
    const now = Date.now();
    this.pendingMarket = undefined;
    this.clearPersistTimer();
    let updated!: PaperState;
    await this.store.update(async (state) => {
      rolloverDay(state, marks, now);
      accrueFunding(state, rates, marks, now);
      state.marks = marks;
      state.fundingRates = rates;
      state.marketAt = now;
      const positionCoins = [
        ...new Set(state.positions.map((position) => position.coin)),
      ];
      const maxLeverage = new Map<string, number>(
        await Promise.all(
          positionCoins.map(
            async (coin): Promise<[string, number]> => [
              coin,
              await this.data.maxLeverageOf(coin),
            ],
          ),
        ),
      );
      const liquidated = liquidate(
        state,
        marks,
        (coin) => maxLeverage.get(coin)!,
        this.builderFee,
        now,
      );
      for (const trade of liquidated) {
        const eventId = `paper:${state.sessionId}:liquidation:${trade.tid}`;
        state.outbox.push({
          type: 'error',
          eventId,
          data: {
            code: 'INSUFFICIENT_MARGIN',
            message: `Paper liquidation on ${trade.coin}`,
            paper: true,
            scope: `paper:${state.sessionId}`,
            eventId,
          },
        });
      }
      updated = state;
    });
    this.cacheState(await this.stateFingerprint(), updated);
    await this.emit('runner_state', { ...health(this.runner), paper: true });
  }
  async flush() {
    await this.queue;
    await this.flushPendingMarket();
  }
}
const PAPER_SUBSCRIPTIONS = { l2Book, trades, bbo } as const;
type PaperSubscriptionMethod = (
  config: { transport: WebSocketTransport },
  params: Record<string, unknown>,
  listener: (data: unknown) => void,
) => Promise<{ unsubscribe: () => Promise<void> }>;

export function paperBackend(): Backend {
  const transport = new WebSocketTransport({
    isTestnet: false, // paper trading always reads mainnet public data
    resubscribe: true,
  });
  const config = { transport };
  return {
    subscribe: (type, params, listener) => {
      const method = Object.hasOwn(PAPER_SUBSCRIPTIONS, type)
        ? (PAPER_SUBSCRIPTIONS[
            type as keyof typeof PAPER_SUBSCRIPTIONS
          ] as unknown as PaperSubscriptionMethod)
        : undefined;
      if (!method)
        throw new AgentCliError(
          'CONFIG_INVALID',
          `Unsupported paper subscription: ${type}`,
        );
      return method(config, params, listener);
    },
    onState: (listener) =>
      transport.events.addEventListener('connectionstatechange', (event) =>
        listener(event.detail),
      ),
    close: async () => {
      await transport.close();
    },
  };
}
export async function startPaperEngine(
  runner: Runner,
  emit: (type: string, data: unknown) => Promise<void>,
  backend: Backend = paperBackend(),
) {
  const engine = new PaperEngine(
    runner,
    new PaperStore(undefined, runner.config.paper.startingBalance),
    backend,
    emit,
  );
  await engine.start();
  return engine;
}
