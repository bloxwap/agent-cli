import { describe, expect, test, vi } from 'vitest';

const exchangeMocks = vi.hoisted(() => ({
  order: vi.fn(async (_config: unknown, _params: unknown) => ({
    status: 'ok',
    action: 'order',
  })),
  cancel: vi.fn(async (_config: unknown, _params: unknown) => ({
    status: 'ok',
    action: 'cancel',
  })),
  cancelByCloid: vi.fn(async (_config: unknown, _params: unknown) => ({
    status: 'ok',
    action: 'cancelByCloid',
  })),
  batchModify: vi.fn(async (_config: unknown, _params: unknown) => ({
    status: 'ok',
    action: 'batchModify',
  })),
  updateLeverage: vi.fn(async (_config: unknown, _params: unknown) => ({
    status: 'ok',
    action: 'updateLeverage',
  })),
  setReferrer: vi.fn(async (_config: unknown, _params: unknown) => ({
    status: 'ok',
    action: 'setReferrer',
  })),
}));

vi.mock('@bloxwap/hyperliquid/api/exchange/order', () => ({
  order: exchangeMocks.order,
}));
vi.mock('@bloxwap/hyperliquid/api/exchange/cancel', () => ({
  cancel: exchangeMocks.cancel,
}));
vi.mock('@bloxwap/hyperliquid/api/exchange/cancelByCloid', () => ({
  cancelByCloid: exchangeMocks.cancelByCloid,
}));
vi.mock('@bloxwap/hyperliquid/api/exchange/batchModify', () => ({
  batchModify: exchangeMocks.batchModify,
}));
vi.mock('@bloxwap/hyperliquid/api/exchange/updateLeverage', () => ({
  updateLeverage: exchangeMocks.updateLeverage,
}));
vi.mock('@bloxwap/hyperliquid/api/exchange/setReferrer', () => ({
  setReferrer: exchangeMocks.setReferrer,
}));

import { createClients, type Signer } from '../src/core/hlclient.js';

describe('core/hlclient', () => {
  test('createClients caches read clients and delegates exchange methods to SDK subpaths', async () => {
    const testnetA = createClients('testnet');
    const testnetB = createClients('testnet');
    expect(testnetA.meta).toBe(testnetB.meta);
    expect(testnetA.exchange).toBeUndefined();

    const signer: Signer = {
      address: `0x${'1'.repeat(40)}`,
      signTypedData: async () => `0x${'0'.repeat(130)}`,
    };
    const nonce = async () => 42;
    const mainnet = createClients('mainnet', signer, nonce);
    expect(mainnet.exchange).toBeDefined();

    await mainnet.exchange!.order({ orders: [], grouping: 'na' });
    await mainnet.exchange!.cancel({ cancels: [] });
    await mainnet.exchange!.cancelByCloid({ cancels: [] });
    await mainnet.exchange!.batchModify({ modifies: [] });
    await mainnet.exchange!.updateLeverage({
      asset: 0,
      isCross: true,
      leverage: 5,
    });
    await mainnet.exchange!.setReferrer!({ code: 'BLOXWAP' });

    for (const fn of Object.values(exchangeMocks)) {
      expect(fn).toHaveBeenCalledTimes(1);
      expect(fn.mock.calls[0][0]).toMatchObject({
        wallet: signer,
        nonceManager: nonce,
      });
    }
  });
});
