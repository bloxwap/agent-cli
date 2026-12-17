import { describe, expect, test, vi } from 'vitest';
import { join } from 'node:path';
import { dispatch } from '../src/core/router.js';
import { migrate, saveConfig } from '../src/core/config.js';
import { type RelayClient } from '../src/funding/relay.js';
import { writeDeposits, type Deposit } from '../src/funding/store.js';
import { cancelOrders, cancelSchema } from '../src/commands/cancel.js';
import { fund, fundSchema } from '../src/commands/fund.js';
import { setLeverage, leverageSchema } from '../src/commands/leverage.js';
import { modifyOrders, modifySchema } from '../src/commands/modify.js';
import { accountFixture, mockTrading, quoteFixture } from './fixtures.js';
import {
  approvedLiveConfig,
  execCommand,
  jsonResponse,
  makeTempDir,
  randomHexAddress,
} from './trade-coverage-helpers.js';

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
