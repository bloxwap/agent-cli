import { describe, expect, test, vi } from 'vitest';
import { migrate } from '../src/core/config.js';
import {
  placeOrder,
  prepareOrder,
  orderSchema,
} from '../src/commands/order.js';
import type { TradingServices } from '../src/core/trading.js';
import { accountFixture, mockTrading } from './fixtures.js';
import { approvedLiveConfig, jsonResponse } from './trade-coverage-helpers.js';

describe('order command coverage', () => {
  test('prepareOrder validates missing mid, limit price, triggerPrice, and delegates other coins', async () => {
    const config = migrate({});
    const services = mockTrading();

    services.mids = async () => ({});
    await expect(
      prepareOrder(
        config,
        orderSchema.parse({
          coin: 'BTC',
          side: 'buy',
          size: '0.001',
          type: 'market',
        }),
        services,
      ),
    ).rejects.toMatchObject({ code: 'UNKNOWN_MARKET' });

    services.mids = async () => ({ BTC: '20000' });
    await expect(
      prepareOrder(
        config,
        orderSchema.parse({
          coin: 'BTC',
          side: 'buy',
          size: '0.001',
          type: 'limit',
        }),
        services,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_PRICE' });

    await expect(
      prepareOrder(
        config,
        orderSchema.parse({
          coin: 'BTC',
          side: 'sell',
          size: '0.001',
          type: 'tp',
          price: '21000',
        }),
        services,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_PRICE' });

    const seenCoins: string[] = [];
    const customServices: TradingServices = {
      ...mockTrading(),
      market: async (coin) => {
        seenCoins.push(coin);
        return {
          name: coin,
          szDecimals: 5,
          maxLeverage: 40,
          asset: coin === 'BTC' ? 0 : 1,
        };
      },
      async state(this: TradingServices) {
        await this.market('ETH');
        return accountFixture;
      },
    };
    await prepareOrder(
      config,
      orderSchema.parse({
        coin: 'BTC',
        side: 'buy',
        size: '0.001',
        price: '20000',
      }),
      customServices,
    );
    expect(seenCoins).toEqual(['BTC', 'ETH']);
  });

  test('placeOrder covers error annotation, idempotent replay, rejection, partial outcome, builders, and persistence failure', async () => {
    const config = approvedLiveConfig();

    const errServices = mockTrading();
    errServices.orderByCloid = async () => {
      throw new Error('raw-error-instance');
    };
    await expect(
      placeOrder(
        config,
        orderSchema.parse({
          coin: 'BTC',
          side: 'buy',
          size: '0.001',
          price: '20000',
        }),
        errServices,
      ),
    ).rejects.toMatchObject({
      code: 'INTERNAL',
      message: 'raw-error-instance',
    });

    errServices.orderByCloid = async () => {
      throw 'raw-string-error';
    };
    await expect(
      placeOrder(
        config,
        orderSchema.parse({
          coin: 'BTC',
          side: 'buy',
          size: '0.001',
          price: '20000',
        }),
        errServices,
      ),
    ).rejects.toMatchObject({
      code: 'INTERNAL',
      message: 'raw-string-error',
    });

    const rejectedCloid = '0x' + 'a'.repeat(32);
    const rejectedInput = orderSchema.parse({
      coin: 'BTC',
      side: 'buy',
      size: '0.001',
      price: '20000',
      cloid: rejectedCloid,
    });
    const rejectServices = mockTrading();
    rejectServices.exchange.order = vi.fn(async () => ({
      status: 'err',
      response: 'Insufficient margin',
    }));
    await expect(
      placeOrder(config, rejectedInput, rejectServices),
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_MARGIN' });
    await expect(
      placeOrder(config, rejectedInput, rejectServices),
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_MARGIN' });
    expect(rejectServices.exchange.order).toHaveBeenCalledTimes(1);

    const completeCloid = '0x' + 'b'.repeat(32);
    const completeInput = orderSchema.parse({
      coin: 'BTC',
      side: 'buy',
      size: '0.001',
      price: '20000',
      cloid: completeCloid,
    });
    const okServices = mockTrading();
    const first = await placeOrder(config, completeInput, okServices);
    expect(first.idempotent).toBe(false);
    const replay = await placeOrder(config, completeInput, okServices);
    expect(replay.idempotent).toBe(true);
    expect(replay.cloid).toBe(completeCloid);
    expect(okServices.exchange.order).toHaveBeenCalledTimes(1);

    const collisionServices = mockTrading();
    collisionServices.orderByCloid = async () => ({
      status: 'ok',
      response: { data: { statuses: [{ resting: { oid: 99 } }] } },
    });
    await expect(
      placeOrder(
        config,
        orderSchema.parse({
          coin: 'BTC',
          side: 'buy',
          size: '0.001',
          price: '20000',
          cloid: '0x' + 'c'.repeat(32),
        }),
        collisionServices,
      ),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });

    const partialConfig = approvedLiveConfig();
    const partialServices = mockTrading();
    partialServices.exchange.order = vi.fn(async () => ({
      status: 'ok',
      response: {
        data: { statuses: [{ resting: { oid: 1 } }, { error: 'bad order' }] },
      },
    }));
    await expect(
      placeOrder(
        partialConfig,
        orderSchema.parse({
          coin: 'BTC',
          side: 'buy',
          size: '0.001',
          price: '20000',
        }),
        partialServices,
      ),
    ).rejects.toMatchObject({
      details: expect.objectContaining({ outcome: 'partial' }),
    });

    const paperBuilderConfig = migrate({
      mode: 'paper',
      builder: {
        address: '0x71b09A08257078A4d642F7Dd7315e656c837329a',
        fee: 10,
      },
    });
    const paperBuilderServices = mockTrading();
    await placeOrder(
      paperBuilderConfig,
      orderSchema.parse({
        coin: 'BTC',
        side: 'buy',
        size: '0.001',
        price: '20000',
      }),
      paperBuilderServices,
    );
    expect(paperBuilderServices.exchange.order).toHaveBeenCalledWith(
      expect.objectContaining({
        builder: {
          b: '0x71b09a08257078a4d642f7dd7315e656c837329a',
          f: 10,
        },
      }),
    );

    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: { body?: string }) => {
        const body = JSON.parse(init?.body ?? '{}') as { type?: string };
        if (body.type === 'maxBuilderFee') return jsonResponse(10);
        throw new Error(`Unexpected info type: ${body.type}`);
      }),
    );
    const liveBuilderConfig = approvedLiveConfig({
      builder: {
        address: '0x71b09A08257078A4d642F7Dd7315e656c837329a',
        fee: 10,
      },
    });
    const liveBuilderServices = mockTrading();
    await placeOrder(
      liveBuilderConfig,
      orderSchema.parse({
        coin: 'BTC',
        side: 'buy',
        size: '0.001',
        price: '20000',
      }),
      liveBuilderServices,
    );
    expect(liveBuilderServices.exchange.order).toHaveBeenCalledWith(
      expect.objectContaining({
        builder: {
          b: '0x71b09a08257078a4d642f7dd7315e656c837329a',
          f: 10,
        },
      }),
    );

    const persistFailConfig = approvedLiveConfig();
    const persistFailServices = mockTrading();
    persistFailServices.exchange.order = vi.fn(async () => ({
      status: 'ok',
      unserializable: 1n,
    }));
    await expect(
      placeOrder(
        persistFailConfig,
        orderSchema.parse({
          coin: 'BTC',
          side: 'buy',
          size: '0.001',
          price: '20000',
        }),
        persistFailServices,
      ),
    ).rejects.toMatchObject({
      code: 'INTERNAL',
      retryable: false,
      details: expect.objectContaining({ outcome: 'accepted' }),
    });
  });
});
