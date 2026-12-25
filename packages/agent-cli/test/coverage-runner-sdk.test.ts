import { afterEach, describe, expect, test, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const sdkMocks = vi.hoisted(() => {
  const subscribeCalls: { type: string; params: Record<string, unknown> }[] =
    [];
  const unsubscribe = vi.fn(async () => {});
  const makeSub = (type: string) =>
    vi.fn(
      async (
        _config: unknown,
        params: Record<string, unknown>,
        _listener: (data: unknown) => void,
      ) => {
        subscribeCalls.push({ type, params });
        return { unsubscribe };
      },
    );
  return {
    transportOptions: null as {
      isTestnet?: boolean;
      resubscribe?: boolean;
    } | null,
    events: new EventTarget(),
    close: vi.fn(async () => {}),
    hlInfo: vi.fn(),
    unsubscribe,
    subscribeCalls,
    userEvents: makeSub('userEvents'),
    userFills: makeSub('userFills'),
    orderUpdates: makeSub('orderUpdates'),
    clearinghouseState: makeSub('clearinghouseState'),
    allMids: makeSub('allMids'),
    l2Book: makeSub('l2Book'),
  };
});

vi.mock('@bloxwap/hyperliquid/transport/websocket', () => ({
  WebSocketTransport: class MockWebSocketTransport {
    events = sdkMocks.events;
    close = sdkMocks.close;
    constructor(options: NonNullable<typeof sdkMocks.transportOptions>) {
      sdkMocks.transportOptions = options;
    }
  },
}));

vi.mock('@bloxwap/hyperliquid/api/subscription/userEvents', () => ({
  userEvents: sdkMocks.userEvents,
}));
vi.mock('@bloxwap/hyperliquid/api/subscription/userFills', () => ({
  userFills: sdkMocks.userFills,
}));
vi.mock('@bloxwap/hyperliquid/api/subscription/orderUpdates', () => ({
  orderUpdates: sdkMocks.orderUpdates,
}));
vi.mock('@bloxwap/hyperliquid/api/subscription/clearinghouseState', () => ({
  clearinghouseState: sdkMocks.clearinghouseState,
}));
vi.mock('@bloxwap/hyperliquid/api/subscription/allMids', () => ({
  allMids: sdkMocks.allMids,
}));
vi.mock('@bloxwap/hyperliquid/api/subscription/l2Book', () => ({
  l2Book: sdkMocks.l2Book,
}));

vi.mock('../src/core/http.js', () => ({
  hlInfo: (...args: unknown[]) => sdkMocks.hlInfo(...args),
}));

import { sdkBackend, startSubscriptions } from '../src/runner/subscriptions.js';
import { Runner } from '../src/runner/lifecycle.js';
import { migrate } from '../src/core/config.js';

const tempDirs: string[] = [];

afterEach(async () => {
  sdkMocks.transportOptions = null;
  sdkMocks.events = new EventTarget();
  sdkMocks.close.mockClear();
  sdkMocks.hlInfo.mockReset();
  sdkMocks.unsubscribe.mockClear();
  sdkMocks.subscribeCalls.length = 0;
  sdkMocks.userEvents.mockClear();
  sdkMocks.userFills.mockClear();
  sdkMocks.orderUpdates.mockClear();
  sdkMocks.clearinghouseState.mockClear();
  sdkMocks.allMids.mockClear();
  sdkMocks.l2Book.mockClear();
  while (tempDirs.length) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('runner/subscriptions sdkBackend and startSubscriptions coverage', () => {
  test('sdkBackend wires transport, subscribe subpaths, onState, close, and gap pagination/errors', async () => {
    const config = migrate({
      network: 'testnet',
      masterAddress: '0x' + 'e'.repeat(40),
    });
    const backend = sdkBackend(config);
    expect(sdkMocks.transportOptions).toEqual({
      isTestnet: true,
      resubscribe: true,
    });

    // subscribe delegates to subscription subpath function
    const sub = await backend.subscribe(
      'userFills',
      { user: config.masterAddress },
      () => {},
    );
    expect(sdkMocks.subscribeCalls).toEqual([
      { type: 'userFills', params: { user: config.masterAddress } },
    ]);
    await sub.unsubscribe();
    expect(sdkMocks.unsubscribe).toHaveBeenCalledTimes(1);

    expect(() => backend.subscribe('unknown', {}, () => {})).toThrow(
      'Unsupported subscription: unknown',
    );

    // onState relays connectionstatechange event detail
    const states: string[] = [];
    backend.onState((s) => states.push(s));
    sdkMocks.events.dispatchEvent(
      new CustomEvent('connectionstatechange', { detail: 'connected' }),
    );
    expect(states).toEqual(['connected']);

    // close closes transport
    await backend.close();
    expect(sdkMocks.close).toHaveBeenCalledTimes(1);

    // gap() with default startTime (< 2000 batch)
    sdkMocks.hlInfo.mockResolvedValueOnce([{ tid: 1, time: 100 }]);
    expect(await backend.gap()).toEqual([{ tid: 1, time: 100 }]);

    // gap() with multi-page pagination (2000 fills with out-of-order times -> then < 2000)
    const page1 = Array.from({ length: 2000 }, (_, i) => ({
      tid: i + 1,
      time: i === 0 ? 5000 : 4000,
    }));
    const page2 = [{ tid: 2001, time: 6000 }];
    sdkMocks.hlInfo.mockResolvedValueOnce(page1).mockResolvedValueOnce(page2);
    const paginated = await backend.gap(1000);
    expect(paginated).toHaveLength(2001);
    expect(sdkMocks.hlInfo).toHaveBeenLastCalledWith(
      'testnet',
      'userFillsByTime',
      expect.objectContaining({ startTime: 5000 }),
    );

    // gap() cannot advance when max time <= startTime
    const stalled = Array.from({ length: 2000 }, (_, i) => ({
      tid: i + 1,
      time: 1000,
    }));
    sdkMocks.hlInfo.mockResolvedValueOnce(stalled);
    await expect(backend.gap(1000)).rejects.toThrow(
      'Fill backfill cannot advance; inspect gap',
    );

    // gap() exceeds 100-page pagination bound
    let nextTime = 2000;
    sdkMocks.hlInfo.mockImplementation(async () => {
      const t = nextTime++;
      return Array.from({ length: 2000 }, (_, i) => ({ tid: i, time: t }));
    });
    await expect(backend.gap(1000)).rejects.toThrow(
      'Fill backfill exceeded pagination bound',
    );
  });

  test('startSubscriptions constructs Subscriptions with sdkBackend and starts it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bloxwap-sdk-start-'));
    tempDirs.push(dir);
    sdkMocks.hlInfo.mockResolvedValueOnce([]);
    const runner = new Runner(
      migrate({
        network: 'mainnet',
        masterAddress: '0x' + 'f'.repeat(40),
        allowedMarkets: ['ETH'],
      }),
      dir,
    );
    const emitted: unknown[] = [];
    try {
      const subs = await startSubscriptions(runner, async (type, data) => {
        emitted.push({ type, data });
      });
      expect(subs.state).toBe('connecting');
      expect(sdkMocks.subscribeCalls.map((c) => c.type)).toEqual([
        'userEvents',
        'userFills',
        'orderUpdates',
        'clearinghouseState',
        'allMids',
        'l2Book',
      ]);
    } finally {
      await runner.shutdown();
    }
    expect(sdkMocks.close).toHaveBeenCalledTimes(1);
  });
});
