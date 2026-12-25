import { afterEach, expect, test, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mockOrdersEnv } from '../scripts/e2e-hl-orders.mjs';
import { restoreUnmockedFetch } from './test-helpers.js';

afterEach(() => {
  restoreUnmockedFetch();
});

const signedOrder = {
  action: {
    type: 'order',
    orders: [
      {
        a: 0,
        b: true,
        p: '7174.9',
        s: '0.00279',
        r: false,
        t: { limit: { tif: 'Alo' } },
        c: '0x' + '1'.repeat(32),
      },
    ],
  },
  nonce: 1,
  signature: { r: '0x' + '1'.repeat(64), s: '0x' + '2'.repeat(64), v: 27 },
};

test('test preload blocks mainnet, mocks Relay and Hyperliquid HTTP/WS orders, and passes through live test services', async () => {
  const home = await mkdtemp(join(tmpdir(), 'bloxwap-e2e-hook-'));
  const previousHome = process.env.HOME;
  const previousMock = process.env[mockOrdersEnv];
  const originalWebSocket = globalThis.WebSocket;
  process.env.HOME = home;
  delete process.env[mockOrdersEnv];
  class FakeWebSocket extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    sent = [];
    constructor(url) {
      super();
      this.url = url;
    }
    send(data) {
      this.sent.push(data);
    }
  }
  try {
    const upstream = vi.fn(async () => Response.json({ liveServiceFixture: true }));
    vi.stubGlobal('fetch', upstream);
    globalThis.WebSocket = FakeWebSocket;
    await import('../scripts/e2e-relay-hook.mjs');
    await expect(fetch('https://api.hyperliquid.xyz/info')).rejects.toThrow('Mainnet');
    await expect(fetch(new Request('https://api.relay.link/quote/v2'))).rejects.toThrow('Mainnet');
    await expect(fetch('https://rpc.hyperliquid.xyz/info')).rejects.toThrow('Mainnet');
    expect(() => new globalThis.WebSocket('wss://api.hyperliquid.xyz/ws')).toThrow('Mainnet');
    await expect(fetch('https://api.testnets.relay.link/quote/v2', {
      body: JSON.stringify({ originChainId: 42161 }),
    })).rejects.toThrow('test-only');
    const quote = await (await fetch(new Request('https://api.testnets.relay.link/quote/v2', {
      method: 'POST', body: JSON.stringify({ originChainId: 421614, originCurrency: '0x' + '0'.repeat(40) }),
    }))).json();
    expect(quote.details.currencyOut.amount).toBe('0');
    expect(await (await fetch('https://api.testnets.relay.link/intents/status?id=test')).json())
      .toEqual({ status: 'success' });

    await expect(fetch('https://api.hyperliquid-testnet.xyz/exchange', {
      method: 'POST',
      body: JSON.stringify(signedOrder),
    })).rejects.toThrow('must not reach the exchange');
    await expect(fetch('https://api.hyperliquid-testnet.xyz/exchange', {
      method: 'POST',
      body: JSON.stringify({
        action: { type: 'withdraw3' },
        nonce: 1,
        signature: signedOrder.signature,
      }),
    })).rejects.toThrow('Unexpected Hyperliquid exchange action');

    process.env[mockOrdersEnv] = '1';
    const ws = new globalThis.WebSocket('wss://api.hyperliquid-testnet.xyz/ws');
    const wsMessages = [];
    ws.addEventListener('message', (event) => wsMessages.push(JSON.parse(event.data)));
    const placed = await (await fetch('https://api.hyperliquid-testnet.xyz/exchange', {
      method: 'POST',
      body: JSON.stringify(signedOrder),
    })).json();
    expect(placed.response.data.statuses[0].resting.oid).toBe(1);
    expect(wsMessages.some((m) => m.channel === 'orderUpdates')).toBe(true);
    expect(await (await fetch('https://api.hyperliquid-testnet.xyz/info', {
      method: 'POST',
      body: JSON.stringify({ type: 'frontendOpenOrders' }),
    })).json()).toMatchObject([{ oid: 1, coin: 'BTC', limitPx: '7174.9' }]);
    ws.send(JSON.stringify({ method: 'post', id: 7, request: { type: 'action', payload: signedOrder } }));
    await vi.waitFor(() =>
      expect(wsMessages.some((m) => m.channel === 'post' && m.data.id === 7)).toBe(true),
    );
    ws.dispatchEvent(new Event('close'));

    await fetch('https://api.hyperliquid-testnet.xyz/info');
    await fetch(new Request('https://example.invalid/v1/other'));
    await fetch('https://api.hyperliquid-testnet.xyz/exchange', {
      method: 'POST',
      body: JSON.stringify({
        action: { type: 'approveAgent', agentAddress: '0x' + '1'.repeat(40) },
        nonce: 2,
        signature: signedOrder.signature,
      }),
    });
    expect(upstream).toHaveBeenCalledTimes(3);
    expect(upstream.mock.calls.map(([url]) => String(url instanceof Request ? url.url : url))).toEqual([
      'https://api.hyperliquid-testnet.xyz/info',
      'https://example.invalid/v1/other',
      'https://api.hyperliquid-testnet.xyz/exchange',
    ]);
  } finally {
    globalThis.WebSocket = originalWebSocket;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousMock === undefined) delete process.env[mockOrdersEnv];
    else process.env[mockOrdersEnv] = previousMock;
    await rm(home, { recursive: true, force: true });
  }
});
