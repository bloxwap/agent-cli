import { afterEach, expect, test, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mocks = vi.hoisted(() => {
  const transportConfigs: {
    isTestnet?: boolean;
    resubscribe?: boolean;
  }[] = [];
  const stateListeners: ((event: { detail: string }) => void)[] = [];
  const subscribeCalls: {
    type: string;
    params: Record<string, unknown>;
    listener: (data: unknown) => void;
  }[] = [];
  const closeFn = vi.fn(async () => {});
  const unsubscribeFn = vi.fn(async () => {});

  class MockWebSocketTransport {
    events = {
      addEventListener: (
        event: string,
        cb: (ev: { detail: string }) => void,
      ) => {
        if (event === 'connectionstatechange') stateListeners.push(cb);
      },
    };
    close = closeFn;
    constructor(options: { isTestnet?: boolean; resubscribe?: boolean }) {
      transportConfigs.push(options);
    }
  }

  const makeSub = (type: string) =>
    vi.fn(
      async (
        _config: unknown,
        params: Record<string, unknown>,
        listener: (data: unknown) => void,
      ) => {
        subscribeCalls.push({ type, params, listener });
        return { unsubscribe: unsubscribeFn };
      },
    );

  return {
    transportConfigs,
    stateListeners,
    subscribeCalls,
    closeFn,
    unsubscribeFn,
    MockWebSocketTransport,
    l2Book: makeSub('l2Book'),
    trades: makeSub('trades'),
    bbo: makeSub('bbo'),
  };
});

vi.mock('@bloxwap/hyperliquid/transport/websocket', () => ({
  WebSocketTransport: mocks.MockWebSocketTransport,
}));

vi.mock('@bloxwap/hyperliquid/api/subscription/l2Book', () => ({
  l2Book: mocks.l2Book,
}));

vi.mock('@bloxwap/hyperliquid/api/subscription/trades', () => ({
  trades: mocks.trades,
}));

vi.mock('@bloxwap/hyperliquid/api/subscription/bbo', () => ({
  bbo: mocks.bbo,
}));

import { paperBackend, startPaperEngine } from '../src/paper/engine.js';
import { Runner } from '../src/runner/lifecycle.js';
import { migrate } from '../src/core/config.js';

const originalFetch = globalThis.fetch;

afterEach(() => {
  vi.stubGlobal('fetch', originalFetch);
  mocks.transportConfigs.length = 0;
  mocks.stateListeners.length = 0;
  mocks.subscribeCalls.length = 0;
  mocks.closeFn.mockClear();
  mocks.unsubscribeFn.mockClear();
  mocks.l2Book.mockClear();
  mocks.trades.mockClear();
  mocks.bbo.mockClear();
});

test('paperBackend wires WebSocketTransport, subscription subpaths, state events, and close', async () => {
  const backend = paperBackend();
  expect(mocks.transportConfigs).toHaveLength(1);
  expect(mocks.transportConfigs[0]).toEqual({
    isTestnet: false,
    resubscribe: true,
  });

  const states: string[] = [];
  backend.onState((state) => states.push(state));
  expect(mocks.stateListeners).toHaveLength(1);
  mocks.stateListeners[0]({ detail: 'connected' });
  expect(states).toEqual(['connected']);

  const listener = vi.fn();
  const sub = await backend.subscribe('l2Book', { coin: 'BTC' }, listener);
  expect(mocks.subscribeCalls).toHaveLength(1);
  expect(mocks.subscribeCalls[0]).toMatchObject({
    type: 'l2Book',
    params: { coin: 'BTC' },
  });
  await sub.unsubscribe();
  expect(mocks.unsubscribeFn).toHaveBeenCalledTimes(1);

  expect(() => backend.subscribe('unknown', {}, listener)).toThrow(
    'Unsupported paper subscription: unknown',
  );

  await backend.close();
  expect(mocks.closeFn).toHaveBeenCalledTimes(1);
});

test('startPaperEngine initializes PaperEngine with default paperBackend and shuts down cleanly', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      new Response(
        JSON.stringify([
          { universe: [{ name: 'BTC' }] },
          [{ markPx: '100', funding: '0' }],
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    ),
  );
  const dir = await mkdtemp(join(tmpdir(), 'bloxwap-paper-start-'));
  const runner = new Runner(
    migrate({ mode: 'paper', allowedMarkets: ['BTC'] }),
    dir,
  );
  const emitted: { type: string; data: unknown }[] = [];
  try {
    const engine = await startPaperEngine(runner, async (type, data) => {
      emitted.push({ type, data });
    });
    await engine.flush();
    expect(mocks.subscribeCalls.map((c) => c.type).sort()).toEqual([
      'bbo',
      'l2Book',
      'trades',
    ]);
    expect(emitted.some((e) => e.type === 'runner_state')).toBe(true);
  } finally {
    await runner.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});
