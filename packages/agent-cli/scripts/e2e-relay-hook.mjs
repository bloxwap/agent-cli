// Loaded only by the explicit testnet e2e harness, never by the packaged CLI.
import { createRequire } from 'node:module';
import {
  emitOrderUpdates,
  hyperliquidHostname,
  inspectWebsocketPayload,
  isHyperliquidTestnetHost,
  isHyperliquidTestnetWs,
  isMainnetHarnessHost,
  mockExchangeAction,
  mockOpenOrders,
  readRequestJson,
  registerOrderSocket,
  rememberUniverse,
  websocketPostResponse,
} from './e2e-hl-orders.mjs';

const originalFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const hostname = hyperliquidHostname(url);
  if (isMainnetHarnessHost(hostname))
    throw new Error('Mainnet requests are forbidden in the CI test harness');
  const target = new URL(url instanceof Request ? url.url : String(url));
  if (target.origin === 'https://api.testnets.relay.link') {
    if (target.pathname.startsWith('/quote/')) {
      const quote = await readRequestJson(url, init);
      if (
        quote.originChainId !== 421614 ||
        quote.originCurrency !== '0x' + '0'.repeat(40)
      )
        throw new Error('Expected the explicit test-only Relay fixture route');
      return Response.json({
        steps: [
          {
            id: 'deposit',
            kind: 'transaction',
            requestId: 'mock-testnet-deposit',
            depositAddress: '0x' + 'b'.repeat(40),
            items: [{ status: 'incomplete', data: {} }],
          },
        ],
        fees: {},
        details: {
          currencyOut: { amount: '0', currency: { decimals: 8 } },
          expiresAt: Date.now() + 60000,
        },
      });
    }
    if (target.pathname.startsWith('/intents/status'))
      return Response.json({ status: 'success' });
    throw new Error('Unexpected Relay mock endpoint');
  }
  if (isHyperliquidTestnetHost(hostname)) {
    const body = await readRequestJson(url, init);
    if (target.pathname === '/exchange' || target.pathname.endsWith('/exchange')) {
      const mocked = mockExchangeAction(body);
      if (mocked) {
        emitOrderUpdates(mocked.updates);
        return Response.json(mocked.response);
      }
    } else if (target.pathname === '/info' || target.pathname.endsWith('/info')) {
      const orders = mockOpenOrders(body.type);
      if (orders) return Response.json(orders);
      const response = await originalFetch(url, init);
      if (body.type === 'meta' || body.type === 'metaAndAssetCtxs') {
        try {
          rememberUniverse(await response.clone().json());
        } catch {
          // Live metadata remains authoritative even if the clone cannot be parsed.
        }
      }
      return response;
    }
  }
  return originalFetch(url, init);
};

function dispatchSocketMessage(socket, frame) {
  if (typeof socket.emit === 'function') {
    socket.emit('message', frame, false);
  } else if (typeof socket.dispatchEvent === 'function') {
    socket.dispatchEvent(new MessageEvent('message', { data: frame }));
  }
}

function wrapWebSocketClass(OriginalWebSocket) {
  return class HarnessWebSocket extends OriginalWebSocket {
    constructor(url, protocols, options) {
      const hostname = hyperliquidHostname(url);
      if (isMainnetHarnessHost(hostname))
        throw new Error('Mainnet requests are forbidden in the CI test harness');
      if (options !== undefined) super(url, protocols, options);
      else if (protocols !== undefined) super(url, protocols);
      else super(url);
      if (isHyperliquidTestnetWs(url)) {
        registerOrderSocket(this);
        const send = this.send.bind(this);
        this.send = (data, ...rest) => {
          const intercepted = inspectWebsocketPayload(data);
          if (intercepted === 'pass') return send(data, ...rest);
          let id;
          try {
            id = JSON.parse(String(data)).id;
          } catch {
            id = undefined;
          }
          emitOrderUpdates(intercepted.updates);
          queueMicrotask(() => {
            if (this.readyState === 1)
              dispatchSocketMessage(
                this,
                JSON.stringify(websocketPostResponse(id, intercepted.response)),
              );
          });
        };
      }
    }
  };
}

if (typeof globalThis.WebSocket === 'function') {
  globalThis.WebSocket = wrapWebSocketClass(globalThis.WebSocket);
}

const require = createRequire(import.meta.url);
try {
  const wsPath = require.resolve('ws');
  const OriginalWebSocket = require(wsPath);
  const WrappedWs = wrapWebSocketClass(OriginalWebSocket);
  WrappedWs.WebSocket = WrappedWs;
  require.cache[wsPath].exports = WrappedWs;
} catch {
  // Native globalThis.WebSocket is already patched; optional `ws` may not be installed.
}
