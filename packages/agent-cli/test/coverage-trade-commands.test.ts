import { afterEach, describe, expect, test, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { commands, dispatch, type Context } from '../src/core/router.js';
import {
  atomicWrite,
  bindApproval,
  configPath,
  migrate,
  saveConfig,
  stateDir,
  type Config,
} from '../src/core/config.js';
import {
  APPROVAL_MAX_AGE_MS,
  approval,
  approvalTemplate,
  type Approval,
} from '../src/wallet/approval.js';
import { setActiveRunner, type Runner } from '../src/runner/lifecycle.js';
import { RelayClient } from '../src/funding/relay.js';
import { writeDeposits, type Deposit } from '../src/funding/store.js';
import { cancelOrders, cancelSchema } from '../src/commands/cancel.js';
import { fund, fundSchema } from '../src/commands/fund.js';
import { setLeverage, leverageSchema } from '../src/commands/leverage.js';
import { modifyOrders, modifySchema } from '../src/commands/modify.js';
import {
  placeOrder,
  prepareOrder,
  orderSchema,
} from '../src/commands/order.js';
import { rotationHandoff, type Rotation } from '../src/commands/rotate.js';
import type { TradingServices } from '../src/core/trading.js';
import { accountFixture, mockTrading, quoteFixture } from './fixtures.js';
import '../src/commands/init.js';
import '../src/commands/revoke.js';
import '../src/commands/rotate.js';

const unmockedFetch = async () => {
  throw new Error('Unit test attempted an unmocked network request');
};

const jsonResponse = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const tempDirs: string[] = [];
const envKeysToClean: string[] = [];

async function makeTempDir(prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function setTempEnv(key: string, value: string) {
  process.env[key] = value;
  envKeysToClean.push(key);
}

function randomHexAddress() {
  return privateKeyToAccount(generatePrivateKey()).address;
}

function approvedLiveConfig(extra: Record<string, unknown> = {}): Config {
  return migrate({
    approved: true,
    approvedNetwork: 'testnet',
    network: 'testnet',
    masterAddress: randomHexAddress(),
    agentAddress: randomHexAddress(),
    agentExpiry: Date.now() + 86_400_000,
    ...extra,
  });
}

async function execCommand(
  name: string,
  input: Record<string, unknown>,
  context: Context = { pretty: false },
) {
  const command = commands.get(name)!;
  const parsed = command.schema.parse(input) as Record<string, unknown>;
  return command.execute(parsed, context);
}

afterEach(async () => {
  vi.stubGlobal('fetch', unmockedFetch);
  setActiveRunner(undefined);
  while (envKeysToClean.length) {
    const key = envKeysToClean.pop()!;
    delete process.env[key];
  }
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('cancel command coverage', () => {
  test('validates selection criteria, cloid presence, coin filters, and empty result', async () => {
    const config = approvedLiveConfig();
    const services = mockTrading();
    const cloidA = '0x' + '1'.repeat(32);
    const cloidB = '0x' + '2'.repeat(32);
    const cloidMissing = '0x' + '9'.repeat(32);

    services.orders = async () => [
      { coin: 'BTC', oid: 1, cloid: cloidA, sz: '1', limitPx: '20000', side: 'B' },
      { coin: 'BTC', oid: 2, cloid: cloidB, sz: '1', limitPx: '20000', side: 'B' },
      { coin: 'BTC', oid: 3, sz: '1', limitPx: '20000', side: 'A' },
      { coin: 'ETH', oid: 4, cloid: '0x' + '3'.repeat(32), sz: '1', limitPx: '2000', side: 'B' },
    ];
    services.market = async (coin) => ({
      name: coin,
      szDecimals: 5,
      maxLeverage: 40,
      asset: coin === 'BTC' ? 0 : 1,
    });

    await expect(
      cancelOrders(config, cancelSchema.parse({}), services),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });

    await expect(
      cancelOrders(config, cancelSchema.parse({ cloid: cloidMissing }), services),
    ).rejects.toMatchObject({ code: 'ORDER_NOT_FOUND' });

    const bySingleCloid = await cancelOrders(
      config,
      cancelSchema.parse({ cloid: cloidA }),
      services,
    );
    expect(bySingleCloid.cancelled).toEqual(['1']);

    const byCoinOnly = await cancelOrders(
      config,
      cancelSchema.parse({ coin: 'BTC' }),
      services,
    );
    expect(byCoinOnly.cancelled).toEqual(['1', '2', '3']);

    const byCoinAndOid = await cancelOrders(
      config,
      cancelSchema.parse({ coin: 'BTC', oid: 2 }),
      services,
    );
    expect(byCoinAndOid.cancelled).toEqual(['2']);

    const byCoinAndCloid = await cancelOrders(
      config,
      cancelSchema.parse({ coin: 'BTC', cloid: cloidB }),
      services,
    );
    expect(byCoinAndCloid.cancelled).toEqual(['2']);

    const noMatch = await cancelOrders(
      config,
      cancelSchema.parse({ coin: 'SOL' }),
      services,
    );
    expect(noMatch).toEqual({ cancelled: [], result: null });

    const dispatched = await dispatch(['cancel', '--paper', '--all']);
    expect(dispatched.exitCode).toBe(0);
    expect(dispatched.body).toMatchObject({ ok: true, mode: 'paper' });
  });
});

describe('fund command coverage', () => {
  test('rejects missing masterAddress and non-positive funding amounts', async () => {
    await expect(
      fund(migrate({}), fundSchema.parse({ qr: false })),
    ).rejects.toMatchObject({ code: 'AGENT_NOT_APPROVED' });

    await expect(
      fund(
        migrate({ masterAddress: randomHexAddress() }),
        fundSchema.parse({ amount: '0', qr: false }),
      ),
    ).rejects.toMatchObject({ code: 'INVALID_SIZE' });
  });

  test('uses mainnet Relay URL by default and handles raced deposits during updateDeposits', async () => {
    const dir = await makeTempDir('bloxwap-fund-cov-');
    const depositsPath = join(dir, 'deposits.json');
    const masterAddress = '0x' + 'a'.repeat(40);
    const config = migrate({ network: 'mainnet', masterAddress });
    const urls: string[] = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: unknown) => {
        const href = String(url);
        urls.push(href);
        if (href.includes('api.relay.link')) return jsonResponse(quoteFixture);
        throw new Error(`Unexpected URL: ${href}`);
      }),
    );

    const route = JSON.stringify([
      'mainnet',
      masterAddress.toLowerCase(),
      42161,
      '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
      6,
      '10000000',
    ]);
    const racedQuote = {
      ...quoteFixture,
      steps: [
        {
          ...quoteFixture.steps![0],
          requestId: 'raced-deposit-id',
        },
      ],
    };

    const result = await fund(config, fundSchema.parse({ amount: '10', qr: false }), {
      path: depositsPath,
      qr: async () => ({ qrAscii: null, qrPath: null }),
      baseline: async () => {
        const deposits: Deposit[] = [
          {
            id: 'other-route',
            network: 'mainnet',
            recipient: masterAddress,
            route: 'other-route',
            quote: quoteFixture,
            expiresAt: Date.now() + 60_000,
            state: 'awaiting_funds',
            baseline: '0',
            createdAt: Date.now(),
            completedSteps: [],
          },
          {
            id: 'expired-same-route',
            network: 'mainnet',
            recipient: masterAddress,
            route,
            quote: quoteFixture,
            expiresAt: Date.now() - 10_000,
            state: 'awaiting_funds',
            baseline: '0',
            createdAt: Date.now() - 20_000,
            completedSteps: [],
          },
          {
            id: 'settled-same-route',
            network: 'mainnet',
            recipient: masterAddress,
            route,
            quote: quoteFixture,
            expiresAt: Date.now() + 60_000,
            state: 'settled',
            baseline: '0',
            createdAt: Date.now(),
            completedSteps: [],
          },
          {
            id: 'raced-deposit-id',
            network: 'mainnet',
            recipient: masterAddress,
            route,
            quote: racedQuote,
            expiresAt: Date.now() + 60_000,
            state: 'awaiting_funds',
            baseline: '0',
            createdAt: Date.now(),
            completedSteps: [],
          },
        ];
        await writeDeposits(deposits, depositsPath);
        return '0';
      },
    });

    expect(urls.some((u) => u.startsWith('https://api.relay.link'))).toBe(true);
    expect(result.depositId).toBe('raced-deposit-id');

    const nonRacedPath = join(dir, 'non-raced.json');
    await writeDeposits(
      [
        {
          id: 'unrelated',
          network: 'mainnet',
          recipient: masterAddress,
          route: 'unrelated',
          quote: quoteFixture,
          expiresAt: Date.now() + 60_000,
          state: 'awaiting_funds',
          baseline: '0',
          createdAt: Date.now(),
          completedSteps: [],
        },
      ],
      nonRacedPath,
    );
    const quoteSpy = vi.fn(async () => quoteFixture);
    const nonRaced = await fund(
      config,
      fundSchema.parse({ amount: '10', qr: false }),
      {
        path: nonRacedPath,
        relay: { quote: quoteSpy } as unknown as RelayClient,
        baseline: async () => '0',
        qr: async () => ({ qrAscii: null, qrPath: null }),
      },
    );
    expect(nonRaced.depositId).toBe('deposit-1');
  });

  test('registered fund command applies network override and handles omitted context.paper', async () => {
    const dir = await makeTempDir('bloxwap-fund-cmd-');
    const cfgPath = join(dir, 'config.json');
    const masterAddress = '0x' + 'a'.repeat(40);
    await saveConfig(migrate({ network: 'testnet', masterAddress }), cfgPath);

    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: unknown, init?: { body?: string }) => {
        const href = String(url);
        urls.push(href);
        if (href.includes('api.relay.link')) return jsonResponse(quoteFixture);
        const body = JSON.parse(init?.body ?? '{}') as { type?: string };
        if (body.type === 'clearinghouseState')
          return jsonResponse(accountFixture);
        throw new Error(`Unexpected request: ${href} ${body.type}`);
      }),
    );

    const res = (await execCommand(
      'fund',
      { amount: '10', qr: false },
      { configPath: cfgPath, network: 'mainnet', pretty: false },
    )) as { depositId: string };
    expect(res.depositId).toBe('deposit-1');
    expect(urls.some((u) => u.startsWith('https://api.relay.link'))).toBe(true);

    // Also cover testnet Relay default URL and explicit context.paper=false ('live').
    const testnetUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: unknown, init?: { body?: string }) => {
        const href = String(url);
        testnetUrls.push(href);
        if (href.includes('api.testnets.relay.link'))
          return jsonResponse(quoteFixture);
        const body = JSON.parse(init?.body ?? '{}') as { type?: string };
        if (body.type === 'clearinghouseState')
          return jsonResponse(accountFixture);
        throw new Error(`Unexpected request: ${href} ${body.type}`);
      }),
    );
    const liveTestnetRes = (await execCommand(
      'fund',
      { amount: '10', qr: false },
      { configPath: cfgPath, paper: false, pretty: false },
    )) as { depositId: string };
    expect(liveTestnetRes.depositId).toBe('deposit-1');
    expect(
      testnetUrls.some((u) => u.startsWith('https://api.testnets.relay.link')),
    ).toBe(true);
  });
});

describe('leverage command coverage', () => {
  test('enforces allowedMarkets and executes registered leverage command in paper mode', async () => {
    const config = approvedLiveConfig({ allowedMarkets: ['ETH'] });
    const services = mockTrading();

    await expect(
      setLeverage(
        config,
        leverageSchema.parse({ coin: 'BTC', leverage: 3 }),
        services,
      ),
    ).rejects.toMatchObject({ code: 'POLICY_REJECTED' });

    const allowedConfig = approvedLiveConfig({ allowedMarkets: ['BTC'] });
    await setLeverage(
      allowedConfig,
      leverageSchema.parse({ coin: 'BTC', leverage: 3 }),
      services,
    );
    expect(services.exchange.updateLeverage).toHaveBeenCalledOnce();

    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: { body?: string }) => {
        const body = JSON.parse(init?.body ?? '{}') as { type?: string };
        if (body.type === 'meta')
          return jsonResponse({
            universe: [{ name: 'BTC', szDecimals: 5, maxLeverage: 40 }],
          });
        if (body.type === 'metaAndAssetCtxs')
          return jsonResponse([
            { universe: [{ name: 'BTC', szDecimals: 5, maxLeverage: 40 }] },
            [{ markPx: '20000', midPx: '20000', funding: '0.0001' }],
          ]);
        if (body.type === 'allMids') return jsonResponse({ BTC: '20000' });
        throw new Error(`Unexpected info type: ${body.type}`);
      }),
    );

    const dispatched = await dispatch([
      'leverage',
      '--paper',
      '--coin',
      'BTC',
      '--leverage',
      '4',
    ]);
    expect(dispatched.exitCode).toBe(0);
    expect(dispatched.body).toMatchObject({ ok: true, mode: 'paper' });
  });
});

describe('modify command coverage', () => {
  test('handles missing identifier, cloid lookup, dailyLoss/leverage caching, and trigger metadata', async () => {
    const config = approvedLiveConfig({ limits: { dailyLoss: 10 } });
    const services = mockTrading();
    const cloid1 = '0x' + '1'.repeat(32);
    const cloid2 = '0x' + '2'.repeat(32);
    const dailyLoss = vi.fn(async () => '1');
    const assetLeverage = vi.fn(async () => 5);
    const market = vi.fn(async () => ({
      name: 'BTC',
      szDecimals: 5,
      maxLeverage: 40,
      asset: 0,
    }));
    services.dailyLoss = dailyLoss;
    services.assetLeverage = assetLeverage;
    services.market = market;
    services.orders = async () => [
      {
        coin: 'BTC',
        oid: 10,
        cloid: cloid1,
        sz: '0.001',
        limitPx: '20000',
        side: 'B',
      },
      {
        coin: 'BTC',
        oid: 11,
        cloid: cloid2,
        sz: '0.001',
        limitPx: '20010',
        side: 'B',
      },
    ];

    await expect(
      modifyOrders(config, modifySchema.parse({}), services),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });

    await modifyOrders(
      config,
      modifySchema.parse({
        modifications: [
          { cloid: cloid1, price: '20005' },
          { cloid: cloid2, price: '20015' },
        ],
      }),
      services,
    );
    expect(dailyLoss).toHaveBeenCalledTimes(1);
    expect(assetLeverage).toHaveBeenCalledTimes(1);
    expect(market).toHaveBeenCalledTimes(1);
    expect(services.exchange.batchModify).toHaveBeenCalledWith({
      modifies: [
        expect.objectContaining({
          oid: cloid1,
          order: expect.objectContaining({ c: cloid1 }),
        }),
        expect.objectContaining({
          oid: cloid2,
          order: expect.objectContaining({ c: cloid2 }),
        }),
      ],
    });

    services.orders = async () => [
      {
        coin: 'BTC',
        oid: 20,
        sz: '0.001',
        limitPx: '21000',
        side: 'A',
        reduceOnly: true,
        isTrigger: true,
        triggerPx: '21000',
        orderType: 'Take Profit Limit',
      },
      {
        coin: 'BTC',
        oid: 21,
        sz: '0.001',
        limitPx: '21000',
        side: 'A',
        reduceOnly: true,
        isTrigger: true,
        orderType: 'Stop Market',
      },
      {
        coin: 'BTC',
        oid: 22,
        sz: '0.001',
        limitPx: '21000',
        side: 'A',
        reduceOnly: true,
        isTrigger: true,
        triggerPx: '19500',
      },
      {
        coin: 'BTC',
        oid: 23,
        sz: '0.001',
        limitPx: '21000',
        side: 'A',
        reduceOnly: true,
        isTrigger: true,
        triggerPx: '19500',
        orderType: 'Limit',
      },
    ];

    await modifyOrders(
      config,
      modifySchema.parse({ oid: 20, price: '21050' }),
      services,
    );
    expect(services.exchange.batchModify).toHaveBeenLastCalledWith(
      expect.objectContaining({
        modifies: [
          expect.objectContaining({
            order: expect.objectContaining({
              t: {
                trigger: {
                  triggerPx: '21000',
                  isMarket: false,
                  tpsl: 'tp',
                },
              },
            }),
          }),
        ],
      }),
    );

    for (const oid of [21, 22, 23]) {
      await expect(
        modifyOrders(config, modifySchema.parse({ oid }), services),
      ).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
    }

    const dispatched = await dispatch([
      'modify',
      '--paper',
      '--oid',
      '999999',
    ]);
    expect(dispatched.exitCode).not.toBe(0);
    expect(dispatched.body).toMatchObject({
      ok: false,
      code: 'ORDER_NOT_FOUND',
      mode: 'paper',
    });
  });
});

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

describe('init command coverage', () => {
  test('validates network, masterAddress, and expiry guards', async () => {
    const dir = await makeTempDir('bloxwap-init-guards-');
    const agentKey = generatePrivateKey();
    const agentAddr = privateKeyToAccount(agentKey).address;
    setTempEnv('COV_INIT_KEY_1', agentKey);

    const cfgApprovedNet = join(dir, 'approved-net.json');
    await saveConfig(
      migrate({
        network: 'testnet',
        approvedNetwork: 'testnet',
        masterAddress: randomHexAddress(),
      }),
      cfgApprovedNet,
    );
    await expect(
      execCommand(
        'init',
        { qr: false },
        { configPath: cfgApprovedNet, network: 'mainnet', pretty: false },
      ),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });

    const cfgUnapprovedAgent = join(dir, 'unapproved-agent.json');
    const master1 = randomHexAddress();
    await saveConfig(
      migrate({
        network: 'testnet',
        agentAddress: agentAddr,
        masterAddress: master1,
        eoaKeyRef: 'env:COV_INIT_KEY_1',
      }),
      cfgUnapprovedAgent,
    );
    await expect(
      execCommand(
        'init',
        { qr: false },
        { configPath: cfgUnapprovedAgent, network: 'mainnet', pretty: false },
      ),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });

    await expect(
      execCommand(
        'init',
        { masterAddress: randomHexAddress(), qr: false },
        { configPath: cfgUnapprovedAgent, network: 'testnet', pretty: false },
      ),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });

    const cfgNoMaster = join(dir, 'no-master.json');
    await saveConfig(migrate({ network: 'testnet' }), cfgNoMaster);
    await expect(
      execCommand('init', { qr: false }, { configPath: cfgNoMaster, pretty: false }),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });

    const cfgExpiry = join(dir, 'expiry.json');
    await saveConfig(
      migrate({ network: 'testnet', masterAddress: randomHexAddress() }),
      cfgExpiry,
    );
    await expect(
      execCommand(
        'init',
        { validUntil: Date.now() - 10_000, qr: false },
        { configPath: cfgExpiry, pretty: false },
      ),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    await expect(
      execCommand(
        'init',
        { validUntil: Date.now() + 181 * 86_400_000, qr: false },
        { configPath: cfgExpiry, pretty: false },
      ),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
  });

  test('covers builder approval lifecycle, cached approval fallback, stale/corrupt files, and submit errors', async () => {
    const dir = await makeTempDir('bloxwap-init-full-');
    const masterWallet = privateKeyToAccount(generatePrivateKey());
    const agentKey = generatePrivateKey();
    const agentAddr = privateKeyToAccount(agentKey).address;
    setTempEnv('COV_INIT_KEY_2', agentKey);

    const cfgPath = join(dir, 'config.json');
    const validUntil = Date.now() + 7 * 86_400_000;
    await saveConfig(
      migrate({
        network: 'testnet',
        masterAddress: masterWallet.address,
        agentAddress: agentAddr,
        eoaKeyRef: 'env:COV_INIT_KEY_2',
        builder: {
          address: '0x71b09A08257078A4d642F7Dd7315e656c837329a',
          fee: 10,
        },
      }),
      cfgPath,
    );

    let exchangeMode: 'ok' | 'nonce' | 'http500' = 'ok';
    let approvedOnExchange = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: unknown, init?: { body?: string }) => {
        const href = String(url);
        if (href.endsWith('/exchange')) {
          if (exchangeMode === 'nonce')
            return jsonResponse({ status: 'err', response: 'Invalid nonce' });
          if (exchangeMode === 'http500')
            return jsonResponse({ error: 'server boom' }, 500);
          return jsonResponse({ status: 'ok', response: { type: 'default' } });
        }
        const body = JSON.parse(init?.body ?? '{}') as { type?: string };
        if (body.type === 'extraAgents')
          return jsonResponse(
            approvedOnExchange
              ? [{ address: agentAddr, validUntil: validUntil + 1000 }]
              : [],
          );
        if (body.type === 'maxBuilderFee')
          return jsonResponse(approvedOnExchange ? 10 : 0);
        if (body.type === 'referral')
          return jsonResponse({ referredBy: { code: 'BLOXWAP' } });
        throw new Error(`Unexpected request: ${href} ${body.type}`);
      }),
    );

    // Same masterAddress & network passes guards and creates both agent & builder approvals.
    const first = (await execCommand(
      'init',
      {
        masterAddress: masterWallet.address,
        eoaKeyRef: 'env:COV_INIT_KEY_2',
        validUntil,
        qr: false,
      },
      { configPath: cfgPath, network: 'testnet', pretty: false },
    )) as {
      approvals: { agent: Approval; builder: Approval; createdAt: number };
      approved: boolean;
    };
    expect(first.approved).toBe(false);
    expect(first.approvals.builder).toBeDefined();

    const approvalPath = join(
      stateDir(),
      `approval-testnet-${masterWallet.address.toLowerCase()}-${agentAddr.toLowerCase()}.json`,
    );

    // Stored approval without expiresAt falls back to createdAt + APPROVAL_MAX_AGE_MS.
    const storedWithoutExpiry = JSON.parse(
      await readFile(approvalPath, 'utf8'),
    ) as Record<string, unknown>;
    delete storedWithoutExpiry.expiresAt;
    await atomicWrite(approvalPath, JSON.stringify(storedWithoutExpiry));

    const reused = (await execCommand(
      'init',
      { validUntil, qr: false },
      { configPath: cfgPath, pretty: false },
    )) as { approvalExpiresAt: number; approvals: { agent: Approval; builder: Approval } };
    expect(reused.approvalExpiresAt).toBe(
      (storedWithoutExpiry.createdAt as number) + APPROVAL_MAX_AGE_MS,
    );

    // Non-nonce AgentCliError from submitApproval is rethrown directly.
    await expect(
      execCommand(
        'init',
        { validUntil, signature: '0x1234', qr: false },
        { configPath: cfgPath, pretty: false },
      ),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });

    // Non-AgentCliError (HTTP 500 object) from submitApproval is rethrown directly.
    exchangeMode = 'http500';
    const agentSig500 = await masterWallet.signTypedData(
      reused.approvals.agent.typedData as Parameters<
        typeof masterWallet.signTypedData
      >[0],
    );
    await expect(
      execCommand(
        'init',
        { validUntil, signature: agentSig500, qr: false },
        { configPath: cfgPath, pretty: false },
      ),
    ).rejects.toMatchObject({ status: 500 });

    // Nonce rejection regenerates approvals and throws CONFIG_INVALID.
    exchangeMode = 'nonce';
    await expect(
      execCommand(
        'init',
        { validUntil, signature: agentSig500, qr: false },
        { configPath: cfgPath, pretty: false },
      ),
    ).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: 'Approval nonce was rejected; sign the regenerated payload',
    });

    // Submit regenerated agent + builder signatures successfully.
    const freshPending = JSON.parse(await readFile(approvalPath, 'utf8')) as {
      agent: Approval;
      builder: Approval;
    };
    const agentSig = await masterWallet.signTypedData(
      freshPending.agent.typedData as Parameters<
        typeof masterWallet.signTypedData
      >[0],
    );
    const builderSig = await masterWallet.signTypedData(
      freshPending.builder.typedData as Parameters<
        typeof masterWallet.signTypedData
      >[0],
    );
    exchangeMode = 'ok';
    approvedOnExchange = true;
    const completed = (await execCommand(
      'init',
      {
        validUntil,
        signature: agentSig,
        builderSignature: builderSig,
        qr: false,
      },
      { configPath: cfgPath, pretty: false },
    )) as { approved: boolean };
    expect(completed.approved).toBe(true);

    // Stale stored approval regenerates when no signature is provided, and rejects when signature/builderSignature is provided.
    const stalePayload = { ...freshPending, createdAt: 1, expiresAt: 2 };
    await atomicWrite(approvalPath, JSON.stringify(stalePayload));
    const regeneratedOk = (await execCommand(
      'init',
      { validUntil, qr: false },
      { configPath: cfgPath, pretty: false },
    )) as { approved: boolean };
    expect(regeneratedOk.approved).toBe(true);

    await atomicWrite(approvalPath, JSON.stringify(stalePayload));
    await expect(
      execCommand(
        'init',
        { validUntil, signature: agentSig, qr: false },
        { configPath: cfgPath, pretty: false },
      ),
    ).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: 'Approval payload expired; sign the regenerated payload',
    });

    await atomicWrite(approvalPath, JSON.stringify(stalePayload));
    await expect(
      execCommand(
        'init',
        { validUntil, builderSignature: builderSig, qr: false },
        { configPath: cfgPath, pretty: false },
      ),
    ).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: 'Approval payload expired; sign the regenerated payload',
    });

    // Corrupt approval JSON throws non-ENOENT/non-ESTALE error.
    await writeFile(approvalPath, '{not-valid-json');
    await expect(
      execCommand(
        'init',
        { validUntil, qr: false },
        { configPath: cfgPath, pretty: false },
      ),
    ).rejects.toBeInstanceOf(SyntaxError);

    // builderSignature when builder fee is 0 (no pending.builder) skips builder submission cleanly,
    // and omitted validUntil covers default 179-day expiry + reusing saved config.agentExpiry + context.paper=false.
    const cfgNoBuilder = join(dir, 'no-builder.json');
    const master2 = privateKeyToAccount(generatePrivateKey());
    await saveConfig(
      migrate({
        network: 'testnet',
        masterAddress: master2.address,
        eoaKeyRef: 'env:COV_INIT_KEY_2',
      }),
      cfgNoBuilder,
    );
    approvedOnExchange = false;
    const defaultExpiryRes = (await execCommand(
      'init',
      { qr: false },
      { configPath: cfgNoBuilder, paper: false, pretty: false },
    )) as { expiry: number };
    expect(defaultExpiryRes.expiry).toBeGreaterThan(Date.now());

    const noBuilderRes = (await execCommand(
      'init',
      { builderSignature: '0x' + '1'.repeat(130), qr: false },
      { configPath: cfgNoBuilder, paper: false, pretty: false },
    )) as { approved: boolean; expiry: number };
    expect(noBuilderRes.approved).toBe(false);
    expect(noBuilderRes.expiry).toBe(defaultExpiryRes.expiry);
  });
});

describe('revoke command coverage', () => {
  test('rejects missing agentAddress and handles no activeRunner plus visible/cleared exchange revocation', async () => {
    const dir = await makeTempDir('bloxwap-revoke-cov-');
    const cfgMissingAgent = join(dir, 'no-agent.json');
    await saveConfig(
      migrate({
        network: 'testnet',
        approvedNetwork: 'testnet',
        masterAddress: randomHexAddress(),
      }),
      cfgMissingAgent,
    );
    await expect(
      execCommand(
        'revoke',
        {},
        { configPath: cfgMissingAgent, pretty: false },
      ),
    ).rejects.toMatchObject({ code: 'AGENT_NOT_APPROVED' });

    const masterWallet = privateKeyToAccount(generatePrivateKey());
    const agentAddr = randomHexAddress();
    const cfgPath = join(dir, 'revoke.json');
    const cfg = migrate({
      network: 'testnet',
      approvedNetwork: 'testnet',
      masterAddress: masterWallet.address,
      agentAddress: agentAddr,
      agentExpiry: Date.now() + 86_400_000,
      approved: true,
    });
    bindApproval(cfg);
    await saveConfig(cfg, cfgPath);

    // First call with activeRunner === undefined prepares revocation payload.
    const prepared = (await execCommand(
      'revoke',
      {},
      { configPath: cfgPath, pretty: false },
    )) as { approval: Approval; exchangeRevoked: boolean };
    expect(prepared.exchangeRevoked).toBe(false);

    const sig = await masterWallet.signTypedData(
      prepared.approval.typedData as Parameters<
        typeof masterWallet.signTypedData
      >[0],
    );

    let extraAgents: { address: string }[] = [{ address: agentAddr }];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: unknown, init?: { body?: string }) => {
        if (String(url).endsWith('/exchange'))
          return jsonResponse({ status: 'ok', response: { type: 'default' } });
        const body = JSON.parse(init?.body ?? '{}') as { type?: string };
        if (body.type === 'extraAgents') return jsonResponse(extraAgents);
        throw new Error(`Unexpected request: ${String(url)} ${body.type}`);
      }),
    );

    await expect(
      execCommand(
        'revoke',
        { signature: sig },
        { configPath: cfgPath, pretty: false },
      ),
    ).rejects.toMatchObject({
      code: 'AGENT_NOT_APPROVED',
      message:
        'Exchange revocation is not yet visible; the agent remains locally disabled',
    });

    extraAgents = [{ address: randomHexAddress() }];
    const revoked = (await execCommand(
      'revoke',
      { signature: sig },
      { configPath: cfgPath, pretty: false },
    )) as { exchangeRevoked: boolean };
    expect(revoked.exchangeRevoked).toBe(true);

    // Active runner present + cancelOrders=true before revocation + activeRunner cleared on both local and exchange revocation.
    const masterWallet2 = privateKeyToAccount(generatePrivateKey());
    const agentKey2 = generatePrivateKey();
    const agentAddr2 = privateKeyToAccount(agentKey2).address;
    setTempEnv('COV_REVOKE_KEY', agentKey2);
    const cfgPath2 = join(dir, 'revoke-active-runner.json');
    const cfg2 = migrate({
      network: 'testnet',
      approvedNetwork: 'testnet',
      masterAddress: masterWallet2.address,
      agentAddress: agentAddr2,
      eoaKeyRef: 'env:COV_REVOKE_KEY',
      agentExpiry: Date.now() + 86_400_000,
      approved: true,
    });
    bindApproval(cfg2);
    await saveConfig(cfg2, cfgPath2);

    const runnerStub = {
      config: structuredClone(cfg2),
      signer: {
        address: agentAddr2 as `0x${string}`,
        signTypedData: async () => '0x' as `0x${string}`,
      },
    } as unknown as Runner;
    setActiveRunner(runnerStub);

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: unknown, init?: { body?: string }) => {
        if (String(url).endsWith('/exchange'))
          return jsonResponse({ status: 'ok', response: { type: 'default' } });
        const body = JSON.parse(init?.body ?? '{}') as { type?: string };
        if (body.type === 'frontendOpenOrders') return jsonResponse([]);
        if (body.type === 'extraAgents') return jsonResponse([]);
        throw new Error(`Unexpected request: ${String(url)} ${body.type}`);
      }),
    );

    const prepWithRunner = (await execCommand(
      'revoke',
      { cancelOrders: true },
      { configPath: cfgPath2, pretty: false },
    )) as { approval: Approval; exchangeRevoked: boolean };
    expect(prepWithRunner.exchangeRevoked).toBe(false);
    expect(runnerStub.signer).toBeUndefined();
    expect(runnerStub.config.revoked).toBe(true);

    const sig2 = await masterWallet2.signTypedData(
      prepWithRunner.approval.typedData as Parameters<
        typeof masterWallet2.signTypedData
      >[0],
    );
    const doneWithRunner = (await execCommand(
      'revoke',
      { signature: sig2 },
      { configPath: cfgPath2, pretty: false },
    )) as { exchangeRevoked: boolean };
    expect(doneWithRunner.exchangeRevoked).toBe(true);
    expect(runnerStub.signer).toBeUndefined();
    expect(runnerStub.config.eoaKeyRef).toBeUndefined();
  });
});

describe('rotate command coverage', () => {
  test('rotationHandoff returns revoke directly when already swapped', async () => {
    const revokeApproval = approval('testnet', 'approveAgent', {
      agentAddress: '0x' + '0'.repeat(40),
      agentName: 'old',
    });
    const rotation = {
      swapped: true,
      revoke: revokeApproval,
    } as unknown as Rotation;
    const swap = vi.fn(async () => {});
    const persist = vi.fn(async () => {});
    const res = await rotationHandoff(rotation, {
      verify: async () => true,
      swap,
      persist,
    });
    expect(res).toBe(revokeApproval);
    expect(swap).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
  });

  test('covers initialization guards, corrupt state, same key, mismatch checks, stale refresh, nonce rejection, default configPath, and revoke visibility', async () => {
    const dir = await makeTempDir('bloxwap-rotate-cov-');

    // Missing masterAddress / agentAddress.
    const cfgUninit = join(dir, 'uninit.json');
    await saveConfig(
      migrate({ network: 'testnet', approvedNetwork: 'testnet' }),
      cfgUninit,
    );
    await expect(
      execCommand('rotate', {}, { configPath: cfgUninit, pretty: false }),
    ).rejects.toMatchObject({ code: 'AGENT_NOT_APPROVED' });

    const masterWallet = privateKeyToAccount(generatePrivateKey());
    const oldKey = generatePrivateKey();
    const oldAddr = privateKeyToAccount(oldKey).address;
    const nextKey = generatePrivateKey();
    const nextAddr = privateKeyToAccount(nextKey).address;
    const thirdKey = generatePrivateKey();
    const thirdAddr = privateKeyToAccount(thirdKey).address;
    setTempEnv('COV_ROT_OLD', oldKey);
    setTempEnv('COV_ROT_NEXT', nextKey);
    setTempEnv('COV_ROT_THIRD', thirdKey);

    const cfgPath = join(dir, 'rotate.json');
    const baseConfig = migrate({
      network: 'testnet',
      approvedNetwork: 'testnet',
      masterAddress: masterWallet.address,
      agentAddress: oldAddr,
      agentName: 'blox-old',
      eoaKeyRef: 'env:COV_ROT_OLD',
      agentExpiry: Date.now() + 86_400_000,
      approved: true,
    });
    bindApproval(baseConfig);
    await saveConfig(baseConfig, cfgPath);

    const rotPath = join(
      stateDir(),
      `rotation-testnet-${masterWallet.address.toLowerCase()}.json`,
    );

    // Same EOA key as current agent rejects.
    await expect(
      execCommand(
        'rotate',
        { eoaKeyRef: 'env:COV_ROT_OLD' },
        { configPath: cfgPath, pretty: false },
      ),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });

    // Corrupt rotation JSON throws non-ENOENT error.
    await writeFile(rotPath, '{corrupt');
    await expect(
      execCommand(
        'rotate',
        { eoaKeyRef: 'env:COV_ROT_NEXT' },
        { configPath: cfgPath, pretty: false },
      ),
    ).rejects.toBeInstanceOf(SyntaxError);
    await rm(rotPath, { force: true });

    let exchangeMode: 'ok' | 'nonce' | 'http500' = 'ok';
    let extraAgents: { address: string; validUntil: number }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: unknown, init?: { body?: string }) => {
        if (String(url).endsWith('/exchange')) {
          if (exchangeMode === 'nonce')
            return jsonResponse({ status: 'err', response: 'Invalid nonce' });
          if (exchangeMode === 'http500')
            return jsonResponse({ error: 'boom' }, 500);
          return jsonResponse({ status: 'ok', response: { type: 'default' } });
        }
        const body = JSON.parse(init?.body ?? '{}') as { type?: string };
        if (body.type === 'extraAgents') return jsonResponse(extraAgents);
        throw new Error(`Unexpected request: ${String(url)} ${body.type}`);
      }),
    );

    // Start valid rotation (creates rotation file).
    const started = (await execCommand(
      'rotate',
      { eoaKeyRef: 'env:COV_ROT_NEXT' },
      { configPath: cfgPath, pretty: false },
    )) as { oldAgent: string; newAgent: string; swapped: boolean };
    expect(started.oldAgent).toBe(oldAddr);
    expect(started.newAgent).toBe(nextAddr);
    expect(started.swapped).toBe(false);

    const savedRot = JSON.parse(await readFile(rotPath, 'utf8')) as Rotation;

    // 1. Account mismatch (old and next).
    await atomicWrite(
      rotPath,
      JSON.stringify({
        ...savedRot,
        old: { ...savedRot.old, masterAddress: randomHexAddress() },
      }),
    );
    await expect(
      execCommand('rotate', {}, { configPath: cfgPath, pretty: false }),
    ).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: 'Rotation belongs to a different account',
    });

    await atomicWrite(
      rotPath,
      JSON.stringify({
        ...savedRot,
        next: { ...savedRot.next, network: 'mainnet' },
      }),
    );
    await expect(
      execCommand('rotate', {}, { configPath: cfgPath, pretty: false }),
    ).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: 'Rotation belongs to a different account',
    });

    // 2. Current signer belongs to neither old nor next.
    await atomicWrite(
      rotPath,
      JSON.stringify({
        ...savedRot,
        old: { ...savedRot.old, agentAddress: thirdAddr },
      }),
    );
    await expect(
      execCommand('rotate', {}, { configPath: cfgPath, pretty: false }),
    ).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: 'Current signer does not belong to this rotation',
    });

    // 3. rotation.swapped && !currentIsNext.
    await atomicWrite(
      rotPath,
      JSON.stringify({ ...savedRot, swapped: true }),
    );
    await expect(
      execCommand('rotate', {}, { configPath: cfgPath, pretty: false }),
    ).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: 'Rotation/config handoff mismatch',
    });

    // 4. Approval fingerprint mismatch (approval and revoke).
    const badApproval = approvalTemplate(savedRot.old, 'approveAgent', {
      agentAddress: thirdAddr,
      agentName: 'tampered',
    });
    await atomicWrite(
      rotPath,
      JSON.stringify({ ...savedRot, approval: badApproval }),
    );
    await expect(
      execCommand('rotate', {}, { configPath: cfgPath, pretty: false }),
    ).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: 'Rotation approval does not match the stored handoff',
    });

    const badRevoke = approvalTemplate(savedRot.old, 'approveAgent', {
      agentAddress: '0x' + '0'.repeat(40),
      agentName: 'wrong-old-name',
    });
    await atomicWrite(
      rotPath,
      JSON.stringify({ ...savedRot, revoke: badRevoke }),
    );
    await expect(
      execCommand('rotate', {}, { configPath: cfgPath, pretty: false }),
    ).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: 'Rotation approval does not match the stored handoff',
    });

    // 5. Stale approval (with and without signature) + stale revoke (with and without revokeSignature).
    await atomicWrite(
      rotPath,
      JSON.stringify({ ...savedRot, approvalCreatedAt: 1 }),
    );
    await expect(
      execCommand(
        'rotate',
        { signature: '0x' + '1'.repeat(130) },
        { configPath: cfgPath, pretty: false },
      ),
    ).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: 'Approval payload expired; sign the regenerated payload',
    });

    await atomicWrite(
      rotPath,
      JSON.stringify({
        ...savedRot,
        approvalCreatedAt: 1,
        revokeCreatedAt: 1,
      }),
    );
    const refreshedBoth = (await execCommand(
      'rotate',
      {},
      { configPath: cfgPath, pretty: false },
    )) as { swapped: boolean };
    expect(refreshedBoth.swapped).toBe(false);

    await atomicWrite(
      rotPath,
      JSON.stringify({ ...savedRot, revokeCreatedAt: 1 }),
    );
    await expect(
      execCommand(
        'rotate',
        { revokeSignature: '0x' + '1'.repeat(130) },
        { configPath: cfgPath, pretty: false },
      ),
    ).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: 'Revoke payload expired; sign the regenerated payload',
    });

    // Restore fresh rotation.
    const freshRot = JSON.parse(await readFile(rotPath, 'utf8')) as Rotation;

    // 6. revokeSignature before swap throws POLICY_REJECTED.
    await expect(
      execCommand(
        'rotate',
        { revokeSignature: '0x' + '1'.repeat(130) },
        { configPath: cfgPath, pretty: false },
      ),
    ).rejects.toMatchObject({
      code: 'POLICY_REJECTED',
      message: 'Approve and swap new agent before revoking old',
    });

    // 7. refreshSigned errors for kind='approval': non-nonce AgentCliError, non-AgentCliError (HTTP 500), and nonceRejected.
    await expect(
      execCommand(
        'rotate',
        { signature: '0x1234' },
        { configPath: cfgPath, pretty: false },
      ),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });

    const approvalSig = await masterWallet.signTypedData(
      freshRot.approval.typedData as Parameters<
        typeof masterWallet.signTypedData
      >[0],
    );
    exchangeMode = 'http500';
    await expect(
      execCommand(
        'rotate',
        { signature: approvalSig },
        { configPath: cfgPath, pretty: false },
      ),
    ).rejects.toMatchObject({ status: 500 });

    exchangeMode = 'nonce';
    await expect(
      execCommand(
        'rotate',
        { signature: approvalSig },
        { configPath: cfgPath, pretty: false },
      ),
    ).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: 'Approval nonce was rejected; sign the regenerated payload',
    });

    // 8. Swap using default configPath() (context.configPath === undefined), submitting signature via refreshSigned,
    //    and hot-swapping activeRunner both during swap and on subsequent already-swapped call.
    const defaultCfg = migrate({
      ...baseConfig,
      revision: 0,
    });
    const defaultCfgFile = configPath();
    await rm(defaultCfgFile, { force: true });
    await saveConfig(defaultCfg);
    try {
      const rotAfterNonce = JSON.parse(
        await readFile(rotPath, 'utf8'),
      ) as Rotation;
      const validApprovalSig = await masterWallet.signTypedData(
        rotAfterNonce.approval.typedData as Parameters<
          typeof masterWallet.signTypedData
        >[0],
      );
      const runnerStub = {
        config: structuredClone(defaultCfg),
        signer: undefined,
      } as unknown as Runner;
      setActiveRunner(runnerStub);

      let exchangeSubmitted = false;
      exchangeMode = 'ok';
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: unknown, init?: { body?: string }) => {
          if (String(url).endsWith('/exchange')) {
            if (exchangeMode === 'nonce')
              return jsonResponse({ status: 'err', response: 'Invalid nonce' });
            if (exchangeMode === 'http500')
              return jsonResponse({ error: 'boom' }, 500);
            exchangeSubmitted = true;
            return jsonResponse({ status: 'ok', response: { type: 'default' } });
          }
          const body = JSON.parse(init?.body ?? '{}') as { type?: string };
          if (body.type === 'extraAgents')
            return jsonResponse(
              exchangeSubmitted ? extraAgents : [],
            );
          throw new Error(`Unexpected request: ${String(url)} ${body.type}`);
        }),
      );
      extraAgents = [
        {
          address: nextAddr,
          validUntil: rotAfterNonce.next.agentExpiry! + 1000,
        },
        {
          address: oldAddr,
          validUntil: baseConfig.agentExpiry! + 1000,
        },
      ];
      const swappedDefault = (await execCommand(
        'rotate',
        { signature: validApprovalSig },
        { pretty: false },
      )) as {
        swapped: boolean;
      };
      expect(swappedDefault.swapped).toBe(true);
      expect(runnerStub.signer?.address.toLowerCase()).toBe(
        nextAddr.toLowerCase(),
      );

      // Already swapped + activeRunner present hits activeRunner update in swapped && !swappedNow branch.
      const resumedWithRunner = (await execCommand(
        'rotate',
        {},
        { pretty: false },
      )) as { swapped: boolean };
      expect(resumedWithRunner.swapped).toBe(true);
      expect(runnerStub.signer?.address.toLowerCase()).toBe(
        nextAddr.toLowerCase(),
      );
      setActiveRunner(undefined);

      // 9. currentIsNext && !rotation.swapped repairs swapped=true, and !verified throws AGENT_NOT_APPROVED.
      const swappedRot = JSON.parse(await readFile(rotPath, 'utf8')) as Rotation;
      await atomicWrite(
        rotPath,
        JSON.stringify({ ...swappedRot, swapped: false }),
      );
      extraAgents = [];
      await expect(
        execCommand('rotate', {}, { pretty: false }),
      ).rejects.toMatchObject({
        code: 'AGENT_NOT_APPROVED',
        message:
          'Replacement agent approval is not visible; keep the old agent until reconciled',
      });

      // 10. Verified with activeRunner === undefined and missing approvalExpiresAt/revokeExpiresAt -> null fallbacks.
      const withoutExpiryFields: Rotation = {
        ...swappedRot,
        swapped: true,
        approvalExpiresAt: undefined,
        revokeExpiresAt: undefined,
      };
      await atomicWrite(rotPath, JSON.stringify(withoutExpiryFields));
      extraAgents = [
        {
          address: nextAddr,
          validUntil: swappedRot.next.agentExpiry! + 1000,
        },
        {
          address: oldAddr,
          validUntil: baseConfig.agentExpiry! + 1000,
        },
      ];
      const resumed = (await execCommand('rotate', {}, { pretty: false })) as {
        approvalExpiresAt: number | null;
        revokeExpiresAt: number | null;
      };
      expect(resumed.approvalExpiresAt).toBeNull();
      expect(resumed.revokeExpiresAt).toBeNull();

      // 11. refreshSigned nonceRejected for kind='revoke'.
      const revokeSig1 = await masterWallet.signTypedData(
        swappedRot.revoke.typedData as Parameters<
          typeof masterWallet.signTypedData
        >[0],
      );
      exchangeMode = 'nonce';
      await expect(
        execCommand('rotate', { revokeSignature: revokeSig1 }, { pretty: false }),
      ).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
        message: 'Approval nonce was rejected; sign the regenerated payload',
      });

      // 12. Revoke submitted but old agent still visible on exchange throws AGENT_NOT_APPROVED.
      const rotForRevoke = JSON.parse(
        await readFile(rotPath, 'utf8'),
      ) as Rotation;
      const revokeSig2 = await masterWallet.signTypedData(
        rotForRevoke.revoke.typedData as Parameters<
          typeof masterWallet.signTypedData
        >[0],
      );
      exchangeMode = 'ok';
      await expect(
        execCommand('rotate', { revokeSignature: revokeSig2 }, { pretty: false }),
      ).rejects.toMatchObject({
        code: 'AGENT_NOT_APPROVED',
        message: 'Old agent revocation is not yet visible',
      });

      // 13. Revoke succeeds when old agent disappears from extraAgents.
      extraAgents = [
        {
          address: nextAddr,
          validUntil: rotForRevoke.next.agentExpiry! + 1000,
        },
      ];
      const finished = (await execCommand(
        'rotate',
        { revokeSignature: revokeSig2 },
        { pretty: false },
      )) as { oldRevoked: boolean };
      expect(finished.oldRevoked).toBe(true);

      // 14. rotation.revoked === true:
      // - with signature: skips archiving
      const withSigOnRevoked = (await execCommand(
        'rotate',
        { signature: '0x' + '1'.repeat(130) },
        { pretty: false },
      )) as { oldRevoked: boolean };
      expect(withSigOnRevoked.oldRevoked).toBe(true);

      // - with revokeSignature (no signature): skips archiving
      const withRevokeSigOnRevoked = (await execCommand(
        'rotate',
        { revokeSignature: revokeSig2 },
        { pretty: false },
      )) as { oldRevoked: boolean };
      expect(withRevokeSigOnRevoked.oldRevoked).toBe(true);

      // - without signature/revokeSignature: archives previous rotation and starts a new one!
      const nextRotation = (await execCommand(
        'rotate',
        { eoaKeyRef: 'env:COV_ROT_THIRD' },
        { pretty: false },
      )) as { oldAgent: string; newAgent: string; oldRevoked: boolean };
      expect(nextRotation.oldAgent).toBe(nextAddr);
      expect(nextRotation.newAgent).toBe(thirdAddr);
      expect(nextRotation.oldRevoked).toBe(false);

      // Complete swap with activeRunner === undefined to cover the no-runner swap branch.
      const thirdRot = JSON.parse(await readFile(rotPath, 'utf8')) as Rotation;
      extraAgents = [
        {
          address: thirdAddr,
          validUntil: thirdRot.next.agentExpiry! + 1000,
        },
      ];
      const swappedThird = (await execCommand('rotate', {}, { pretty: false })) as {
        swapped: boolean;
      };
      expect(swappedThird.swapped).toBe(true);
    } finally {
      await rm(defaultCfgFile, { force: true });
    }
  });
});

