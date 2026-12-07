import { describe, expect, test, vi } from 'vitest';

vi.mock('@bloxwap/hyperliquid/transport/websocket', () => ({
  WebSocketTransport: class MockWebSocketTransport {
    readonly isTestnet: boolean;
    constructor(options: { isTestnet?: boolean } = {}) {
      this.isTestnet = Boolean(options.isTestnet);
    }
  },
}));

import { createClients, type Signer } from '../src/core/hlclient.js';

describe('core/hlclient', () => {
  test('createClients builds subscriptions for testnet and mainnet and caches read clients', () => {
    const testnetA = createClients('testnet');
    const testnetB = createClients('testnet');
    expect(testnetA.info).toBe(testnetB.info);
    expect(testnetA.meta).toBe(testnetB.meta);

    const testnetSub = testnetA.subscriptions();
    expect((testnetSub.transport as unknown as { isTestnet: boolean }).isTestnet).toBe(true);
    expect(testnetSub.client).toBeDefined();

    const signer: Signer = {
      address: `0x${'1'.repeat(40)}`,
      signTypedData: async () => `0x${'0'.repeat(130)}`,
    };
    const mainnet = createClients('mainnet', signer, async () => Date.now());
    expect(mainnet.exchange).toBeDefined();

    const mainnetSub = mainnet.subscriptions();
    expect((mainnetSub.transport as unknown as { isTestnet: boolean }).isTestnet).toBe(false);
    expect(mainnetSub.client).toBeDefined();
  });
});
