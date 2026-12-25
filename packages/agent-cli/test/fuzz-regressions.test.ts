import { describe, expect, test, vi } from 'vitest';
import { createServer } from 'node:net';
import {
  appendFile,
  chmod,
  mkdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import '../src/commands/config.js';
import { AgentCliError, normalizeError } from '../src/errors/index.js';
import {
  mapHyperliquidError,
  mapNetworkError,
  mapRelayError,
} from '../src/errors/mappers.js';
import { migrate, saveConfig } from '../src/core/config.js';
import { commands, dispatch, register } from '../src/core/router.js';
import { runCli } from '../src/core/cli-main.js';
import { jsonRequest } from '../src/core/http.js';
import { Logger, redact } from '../src/core/logger.js';
import { MetaCache, roundPrice, roundSize } from '../src/core/meta.js';
import { evaluateRisk } from '../src/core/risk.js';
import { approvedBuilder } from '../src/core/builder.js';
import { dailyLossFromPortfolio, exchangeAction } from '../src/core/trading.js';
import { acquireFileLock, parseLock, pidLiveness } from '../src/core/lock.js';
import { nextNonce } from '../src/core/nonce.js';
import { appendOnce } from '../src/core/journal.js';
import { AuditStore, readAudit } from '../src/core/audit.js';
import { responseOids } from '../src/core/idempotency.js';
import { operationForFill, requestDigest } from '../src/core/operations.js';
import { orderSchema, prepareOrder } from '../src/commands/order.js';
import { leverageSchema, setLeverage } from '../src/commands/leverage.js';
import { readLogs } from '../src/commands/logs.js';
import {
  accountBalance,
  expiryStatus,
  positions,
} from '../src/commands/read.js';
import { Runner } from '../src/runner/lifecycle.js';
import { rpcAuth, rpcCall, rpcServer, socketPath } from '../src/runner/rpc.js';
import {
  EventStore,
  followEvents,
  readEvents,
  type RunnerEvent,
} from '../src/runner/events.js';
import { Subscriptions, sdkBackend } from '../src/runner/subscriptions.js';
import { parseUsdc } from '../src/funding/amounts.js';
import { matchLedgerDeposit } from '../src/funding/status.js';
import {
  validateRelayEndpoint,
  validateRelaySignaturePayload,
} from '../src/funding/signature-validation.js';
import { renderQr } from '../src/funding/qr.js';
import {
  PERPS_USDC,
  validateQuote,
  type QuoteRequest,
} from '../src/funding/relay.js';
import type { Deposit } from '../src/funding/store.js';
import { resolveSecret } from '../src/wallet/secret.js';
import { prepareEoaAgent } from '../src/wallet/eoa.js';
import { assertAgentTypedData } from '../src/wallet/policy.js';
import { assertSafeInput } from '../src/wallet/safety.js';
import { assertAgentValid, expiryWarnings } from '../src/wallet/expiry.js';
import {
  submitFreshApproval,
  validateApproval,
} from '../src/wallet/approval.js';
import {
  accountEquity,
  accrueFunding,
  applyFill,
  initialMargin,
  initialPaperState,
  leverageOf,
  liquidationPx,
  matchOrders,
  restOrder,
} from '../src/paper/simulator.js';
import {
  paperAccountState,
  paperExchange,
  validateBook,
} from '../src/paper/services.js';
import { PaperStore } from '../src/paper/store.js';
import { PaperEngine, paperBackend } from '../src/paper/engine.js';
import { mockTrading, quoteFixture } from './fixtures.js';
import { makeSocketTempDir } from './test-helpers.js';

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await makeSocketTempDir();
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('FUZZ-001: rpcCall deadlock & malformed response hardening', () => {
  test('rejects promptly on JSON-RPC error without .data, null frames, invalid JSON, and unserializable params', async () => {
    await withTempDir(async (dir) => {
      const sock = join(dir, 'raw.sock');
      let reply = '';
      const server = createServer((socket) => {
        socket.once('data', () => {
          socket.write(reply);
        });
      });
      await new Promise<void>((res) => server.listen(sock, res));
      try {
        reply =
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            error: { code: -32000, message: 'plain error without data' },
          }) + '\n';
        await expect(rpcCall('status', {}, sock, 1_000)).rejects.toMatchObject({
          code: 'INTERNAL',
          message: 'plain error without data',
        });

        reply =
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            error: { code: -32000, data: null },
          }) + '\n';
        await expect(rpcCall('status', {}, sock, 1_000)).rejects.toMatchObject({
          code: 'INTERNAL',
          message: 'Invalid runner error',
        });

        reply =
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            error: {
              code: -32000,
              data: { code: 'toString', message: 'bad code' },
            },
          }) + '\n';
        await expect(rpcCall('status', {}, sock, 1_000)).rejects.toMatchObject({
          code: 'INTERNAL',
          message: 'bad code',
        });

        reply = 'null\n';
        await expect(rpcCall('status', {}, sock, 1_000)).rejects.toMatchObject({
          code: 'NETWORK_ERROR',
          message: 'Invalid runner response',
        });

        reply = '{invalid-json}\n';
        await expect(rpcCall('status', {}, sock, 1_000)).rejects.toMatchObject({
          code: 'NETWORK_ERROR',
        });

        // Unserializable BigInt / circular params must reject cleanly, never crash connect handler.
        await expect(
          rpcCall('status', { amount: 1n }, sock, 1_000),
        ).rejects.toBeInstanceOf(AgentCliError);
        const cyclic: Record<string, unknown> = {};
        cyclic.self = cyclic;
        await expect(
          rpcCall('status', cyclic, sock, 1_000),
        ).rejects.toBeInstanceOf(AgentCliError);

        // Auth handshake with null response rejects cleanly instead of throwing raw TypeError.
        reply = 'null\n';
        await expect(
          rpcCall('status', {}, sock, 1_000, {
            secret: 'a'.repeat(64),
            token: 'tok',
            pid: process.pid,
          }),
        ).rejects.toMatchObject({
          code: 'NETWORK_ERROR',
          message: 'Invalid runner response',
        });
      } finally {
        await new Promise<void>((res) => server.close(() => res()));
      }
    });
  });
});

describe('FUZZ-002: boundedMarketPrice sell slippage floor at >= $100,000 and non-finite slippage', () => {
  test('never violates sell slippage floor for BTC-scale prices and rejects non-finite slippage', async () => {
    const cases: [string, number, number][] = [
      ['100000.5', 0, 5],
      ['100000.5', 0.01, 5],
      ['123456.7', 0.01, 5],
      ['123456.7', 0.001, 5],
      ['123456.7', 0.1, 5],
      ['1234567.8', 0, 5],
      ['1234567.8', 0.01, 0],
      ['10000.5', 0, 5],
      ['0.1', 0.01, 5],
    ];
    for (const [mid, slippage, szDecimals] of cases) {
      const clients = mockTrading();
      clients.market = async () => ({
        name: 'BTC',
        szDecimals,
        maxLeverage: 40,
        asset: 0,
      });
      clients.mids = async () => ({ BTC: mid });
      const order = await prepareOrder(
        migrate({}),
        orderSchema.parse({
          coin: 'BTC',
          side: 'sell',
          size: szDecimals === 0 ? '1' : '0.001',
          type: 'market',
          slippage,
        }),
        clients,
      );
      const midUnits = parseUsdc(mid, 18);
      const ratio = BigInt(Math.round(slippage * 1e9));
      const floor =
        (midUnits * (1_000_000_000n - ratio) + 999_999_999n) / 1_000_000_000n;
      expect(parseUsdc(order.p, 18)).toBeGreaterThanOrEqual(floor);
      expect(roundPrice(order.p, szDecimals)).toBe(order.p);
    }

    const clients = mockTrading();
    clients.mids = async () => ({ BTC: '100000' });
    for (const badSlippage of [Number.NaN, Number.POSITIVE_INFINITY, -0.01, 1]) {
      await expect(
        prepareOrder(
          migrate({}),
          {
            coin: 'BTC',
            side: 'sell',
            size: '0.001',
            type: 'market',
            tif: 'Gtc',
            reduceOnly: false,
            slippage: badSlippage,
          },
          clients,
        ),
      ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    }
  });
});

describe('FUZZ-003: redact() linear-time PEM, cycle/depth guard, __proto__ safety, Logger queue recovery', () => {
  test('PEM redaction runs in linear time, breaks cycles/depth, and preserves Object.prototype', () => {
    redact('warmup');
    const evil1 = '-----BEGIN A-----'.repeat(10_000);
    const evil2 = '-----BEGIN A-----'.repeat(10_000) + '-----END A-B-----';
    const start = performance.now();
    const out1 = redact(evil1);
    const out2 = redact(evil2);
    expect(out1).toBe(evil1);
    expect(out2).toBe(evil2);
    expect(performance.now() - start).toBeLessThan(5_000);

    expect(
      redact(
        'before -----BEGIN PRIVATE KEY-----\nSECRET\n-----END PRIVATE KEY----- after',
      ),
    ).toBe('before [REDACTED] after');

    const cyclic: Record<string, unknown> = { ok: 1 };
    cyclic.self = cyclic;
    expect(redact(cyclic)).toEqual({ ok: 1, self: '[Circular]' });

    let deep: Record<string, unknown> = { leaf: 'ok' };
    for (let i = 0; i < 80; i++) deep = { child: deep };
    const redactedDeep = redact(deep);
    expect(JSON.stringify(redactedDeep)).toContain('[MaxDepth]');

    const protoPayload = JSON.parse(
      '{"__proto__":{"polluted":true},"safe":"ok"}',
    ) as Record<string, unknown>;
    const redactedProto = redact(protoPayload) as Record<string, unknown>;
    expect(Object.getPrototypeOf(redactedProto)).toBe(Object.prototype);
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();

    expect(redact({ big: 42n })).toEqual({ big: '42' });
  });

  test('Logger queue continues writing subsequent entries after a write error', async () => {
    await withTempDir(async (dir) => {
      const target = join(dir, 'logs');
      await writeFile(target, 'blocking-file');
      const logger = new Logger({ directory: target, stderr: () => {} });
      logger.log('info', 'first-fails');
      await expect(logger.flush()).rejects.toThrow();

      await rm(target);
      logger.log('info', 'second-succeeds');
      await expect(logger.flush()).resolves.toBeUndefined();
    });
  });
});

describe('FUZZ-004: roundSize() and roundPrice() normalize FormatError to INVALID_SIZE / INVALID_PRICE', () => {
  test('small values and invalid precisions throw AgentCliError instead of raw FormatError', async () => {
    expect(() => roundSize('0.000001', 5)).toThrow(AgentCliError);
    try {
      roundSize('0.000001', 5);
    } catch (error) {
      expect(error).toBeInstanceOf(AgentCliError);
      expect((error as AgentCliError).code).toBe('INVALID_SIZE');
    }

    try {
      roundPrice('0.001', 5);
    } catch (error) {
      expect(error).toBeInstanceOf(AgentCliError);
      expect((error as AgentCliError).code).toBe('INVALID_PRICE');
    }

    expect(() => roundSize('1', 7)).toThrow(
      expect.objectContaining({ code: 'INVALID_SIZE' }),
    );
    expect(() => roundPrice('1', -1)).toThrow(
      expect.objectContaining({ code: 'INVALID_PRICE' }),
    );

    const clients = mockTrading();
    await expect(
      prepareOrder(
        migrate({}),
        orderSchema.parse({
          coin: 'BTC',
          side: 'buy',
          size: '0.000001',
          price: '20000',
        }),
        clients,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_SIZE' });
    await expect(
      prepareOrder(
        migrate({}),
        orderSchema.parse({
          coin: 'BTC',
          side: 'buy',
          size: '0.001',
          price: '0.001',
        }),
        clients,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_PRICE' });
  });
});

describe('FUZZ-005: fail-closed risk, leverage, builder, dailyLoss, expiry, and double-minus checks', () => {
  test('evaluateRisk fails closed on NaN limits, negative valuationPrice, and double-minus strings', () => {
    const baseIntent = {
      coin: 'BTC',
      side: 'buy' as const,
      size: '1',
      price: '100',
      leverage: 2,
    };
    const baseState = {
      positionSize: '0',
      dailyLoss: '0',
      openOrders: 0,
      marketMaxLeverage: 40,
    };
    expect(() =>
      evaluateRisk(
        migrate({ limits: { maxLeverage: 10 } }),
        { ...baseIntent, leverage: 100 },
        { ...baseState, marketMaxLeverage: Number.NaN },
      ),
    ).toThrow(expect.objectContaining({ code: 'POLICY_REJECTED' }));

    expect(() =>
      evaluateRisk(
        migrate({ limits: { maxOpenOrders: 5 } }),
        baseIntent,
        { ...baseState, openOrders: Number.NaN },
      ),
    ).toThrow(expect.objectContaining({ code: 'POLICY_REJECTED' }));

    expect(() =>
      evaluateRisk(
        migrate({ limits: { maxNotional: 10 } }),
        { ...baseIntent, valuationPrice: '-100' },
        baseState,
      ),
    ).toThrow(expect.objectContaining({ code: 'POLICY_REJECTED' }));

    expect(() =>
      evaluateRisk(migrate({}), { ...baseIntent, size: '--1' }, baseState),
    ).toThrow(expect.objectContaining({ code: 'INVALID_SIZE' }));

    expect(() =>
      evaluateRisk(
        migrate({ limits: { dailyLoss: 10 } }),
        baseIntent,
        { ...baseState, dailyLoss: '-5' },
      ),
    ).toThrow(expect.objectContaining({ code: 'POLICY_REJECTED' }));
  });

  test('setLeverage, approvedBuilder, dailyLossFromPortfolio, expiry, and fill fees fail closed', async () => {
    const config = migrate({
      approved: true,
      agentAddress: '0x' + 'b'.repeat(40),
      approvedNetwork: 'testnet',
      masterAddress: '0x' + '1'.repeat(40),
      agentExpiry: Date.now() + 60_000,
      limits: { maxLeverage: 10 },
      builder: { address: '0x' + 'c'.repeat(40), fee: 10 },
    });
    const services = mockTrading();
    services.market = async () => ({
      name: 'BTC',
      szDecimals: 5,
      maxLeverage: Number.NaN,
      asset: 0,
    });
    await expect(
      setLeverage(
        config,
        leverageSchema.parse({ coin: 'BTC', leverage: 5 }),
        services,
      ),
    ).rejects.toMatchObject({ code: 'POLICY_REJECTED' });

    await expect(
      approvedBuilder(config, async () => Number.NaN),
    ).rejects.toMatchObject({ code: 'AGENT_NOT_APPROVED' });
    await expect(
      approvedBuilder(config, async () => undefined as unknown as number),
    ).rejects.toMatchObject({ code: 'AGENT_NOT_APPROVED' });

    const now = Date.UTC(2026, 0, 2, 1, 0, 0);
    const midnight = Date.UTC(2026, 0, 2, 0, 0, 0);
    expect(() =>
      dailyLossFromPortfolio(
        [
          [
            'day',
            {
              pnlHistory: [
                [midnight, '0'],
                [now, '--10'],
              ],
            },
          ],
        ],
        now,
      ),
    ).toThrow(expect.objectContaining({ code: 'POLICY_REJECTED' }));

    expect(() => assertAgentValid(config, Number.NaN)).toThrow(
      expect.objectContaining({ code: 'AGENT_EXPIRED' }),
    );
    expect(() => expiryStatus(config, Number.NaN)).toThrow(
      expect.objectContaining({ code: 'CONFIG_INVALID' }),
    );
    await expect(
      expiryWarnings(config, { now: Number.NaN }),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });

    await withTempDir(async (dir) => {
      const store = new EventStore(join(dir, 'events.jsonl'));
      await expect(
        store.append('fill', { tid: 1, fee: '--1' }),
      ).rejects.toMatchObject({ code: 'INVALID_SIZE' });
    });
  });
});

describe('FUZZ-006: config set array.length and config get prototype keys', () => {
  test('rejects array-property mutation with CONFIG_INVALID and returns null with data key on prototype keys', async () => {
    await withTempDir(async (dir) => {
      const cfgPath = join(dir, 'config.json');
      await saveConfig(migrate({}), cfgPath);

      const badSet = await dispatch([
        'config',
        'set',
        'allowedMarkets.length',
        '-1',
        '--config',
        cfgPath,
      ]);
      expect(badSet.exitCode).toBe(2);
      expect(badSet.body).toMatchObject({ ok: false, code: 'CONFIG_INVALID' });

      const protoGet = await dispatch([
        'config',
        'get',
        'toString',
        '--config',
        cfgPath,
      ]);
      expect(protoGet.exitCode).toBe(0);
      const serialized = JSON.parse(JSON.stringify(protoGet.body)) as Record<
        string,
        unknown
      >;
      expect('data' in serialized).toBe(true);
      expect(serialized.data).toBeNull();

      const arrPropGet = await dispatch([
        'config',
        'get',
        'allowedMarkets.length',
        '--config',
        cfgPath,
      ]);
      expect(arrPropGet.body).toMatchObject({ ok: true, data: null });
    });
  });
});

describe('FUZZ-007: CRLF followEvents byte-offset tracking and schema-corrupt journal tails', () => {
  test('followEvents reads CRLF event journals across appends without offset drift', async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, 'events.jsonl');
      const makeEvent = (seq: number) =>
        JSON.stringify({
          seq,
          timestamp: '2026-01-01T00:00:00.000Z',
          type: 'error',
          data: { n: seq },
          mode: 'live',
          paper: false,
        });
      await writeFile(
        path,
        [1, 2, 3, 4].map(makeEvent).join('\r\n') + '\r\n',
      );

      const received: RunnerEvent[] = [];
      const controller = new AbortController();
      const runner = followEvents({
        path,
        interval: 10,
        signal: controller.signal,
        write: (event) => {
          received.push(event);
          if (received.length === 4) {
            void appendFile(path, makeEvent(5) + '\r\n');
          } else if (received.length === 5) {
            controller.abort();
          }
        },
      });
      await runner;
      expect(received.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    });
  });

  test('EventStore and AuditStore normalize valid-JSON schema-corrupt tail lines to CONFIG_INVALID', async () => {
    await withTempDir(async (dir) => {
      const eventsPath = join(dir, 'events.jsonl');
      await writeFile(eventsPath, '{}\n');
      await expect(readEvents(eventsPath)).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
      });
      await expect(
        new EventStore(eventsPath).append('error', { ok: false }),
      ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });

      const auditPath = join(dir, 'audit.jsonl');
      await writeFile(auditPath, '{}\n');
      await expect(readAudit(auditPath)).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
      });
      await expect(
        new AuditStore(auditPath).append('intent', { a: 1 }, { intentId: '1' }),
      ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    });
  });
});

describe('FUZZ-008: upstream WS/API null boundaries and HIP-3 colon coin names', () => {
  test('parseUsdc, validateBook, MetaCache, exchangeAction, read helpers, and matchLedgerDeposit reject nulls cleanly', async () => {
    expect(() => parseUsdc(123 as unknown as string, 18)).toThrow(
      expect.objectContaining({ code: 'INVALID_SIZE' }),
    );
    expect(() =>
      validateBook({
        bids: [null as unknown as { px: string; sz: string }],
        asks: [],
      }),
    ).toThrow(expect.objectContaining({ code: 'UPSTREAM_ERROR' }));

    const cache = new MetaCache(
      async () => null as unknown as { universe: [] },
    );
    await expect(cache.refresh()).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR',
    });

    await expect(
      exchangeAction('order', async () => null),
    ).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });

    expect(() =>
      dailyLossFromPortfolio(null as unknown as []),
    ).toThrow(expect.objectContaining({ code: 'POLICY_REJECTED' }));
    expect(() =>
      dailyLossFromPortfolio([['day', null as unknown as { pnlHistory: [] }]]),
    ).toThrow(expect.objectContaining({ code: 'POLICY_REJECTED' }));

    expect(() => accountBalance(null as never)).toThrow(
      expect.objectContaining({ code: 'UPSTREAM_ERROR' }),
    );
    expect(() =>
      positions({ assetPositions: [null as never] } as never),
    ).toThrow(expect.objectContaining({ code: 'UPSTREAM_ERROR' }));

    const deposit: Deposit = {
      id: 'd1',
      network: 'testnet',
      recipient: '0x' + 'a'.repeat(40),
      route: 'r',
      quote: structuredClone(quoteFixture),
      expiresAt: Date.now() + 60_000,
      state: 'pending',
      baseline: '0',
      createdAt: 0,
      completedSteps: [],
      destinationTxHashes: ['0xabc'],
    };
    expect(
      matchLedgerDeposit(
        deposit,
        [null as never, { time: 1, delta: null as never }],
        new Set(),
      ),
    ).toBeNull();
  });

  test('Subscriptions preserves HIP-3 colon coins and emits UPSTREAM_ERROR on malformed fills', async () => {
    await withTempDir(async (dir) => {
      const runner = new Runner(
        migrate({
          allowedMarkets: ['xyz:BTC'],
          masterAddress: '0x' + 'a'.repeat(40),
        }),
        dir,
      );
      const subscribed: { type: string; params: Record<string, unknown> }[] =
        [];
      const listeners = new Map<string, (data: unknown) => void>();
      const emitted: { type: string; data: unknown }[] = [];
      const manager = new Subscriptions(
        runner,
        {
          subscribe: async (type, params, listener) => {
            subscribed.push({ type, params });
            listeners.set(type, listener);
            return { unsubscribe: async () => {} };
          },
          onState: () => {},
          close: async () => {},
          gap: async () => [],
        },
        async (type, data) => {
          emitted.push({ type, data });
        },
      );
      try {
        await manager.start();
        expect(subscribed).toContainEqual({
          type: 'l2Book',
          params: { coin: 'xyz:BTC' },
        });
        listeners.get('userFills')?.(null);
        listeners.get('userFills')?.({ fills: [null] });
        listeners.get('userEvents')?.({ fills: null });
        await manager.flush();
        const errors = emitted.filter((e) => e.type === 'error');
        expect(errors).toHaveLength(3);
        for (const err of errors)
          expect(err.data).toMatchObject({ code: 'UPSTREAM_ERROR' });
      } finally {
        await runner.shutdown();
      }
    });
  });

  test('PaperEngine emits UPSTREAM_ERROR instead of INTERNAL TypeError on malformed WS frames', async () => {
    await withTempDir(async (dir) => {
      const runner = new Runner(
        migrate({ mode: 'paper', allowedMarkets: ['BTC'] }),
        dir,
      );
      const store = new PaperStore(dir, 10_000);
      const listeners = new Map<string, (data: unknown) => void>();
      const emitted: { type: string; data: unknown }[] = [];
      const engine = new PaperEngine(
        runner,
        store,
        {
          subscribe: async (type, _params, listener) => {
            listeners.set(type, listener);
            return { unsubscribe: async () => {} };
          },
          onState: () => {},
          close: async () => {},
        },
        async (type, data) => {
          emitted.push({ type, data });
        },
        {
          book: async () => ({ bids: [], asks: [] }),
          marks: async () => ({ BTC: '100' }),
          fundingRates: async () => ({ BTC: '0' }),
          mids: async () => ({ BTC: '100' }),
          coinOfAsset: async () => 'BTC',
          maxLeverageOf: async () => 40,
        },
      );
      try {
        await engine.start();
        await engine.flush();
        listeners.get('trades')?.(null);
        listeners.get('trades')?.({ trades: null });
        listeners.get('trades')?.([null]);
        listeners.get('l2Book')?.({
          coin: 'BTC',
          time: Date.now(),
          side: 'B',
        });
        listeners.get('l2Book')?.({
          coin: 'BTC',
          time: Date.now(),
          levels: [[null], []],
        });
        await engine.flush();
        const errors = emitted.filter((e) => e.type === 'error');
        expect(errors).toHaveLength(5);
        for (const err of errors)
          expect(err.data).toMatchObject({ code: 'UPSTREAM_ERROR' });
      } finally {
        await runner.shutdown();
      }
    });
  });
});

describe('FUZZ-009: rpcServer __context validation, prototype aliases, and Runner.shutdown null runner.pid', () => {
  test('rpcServer rejects non-string __context.configPath and prototype method names with CONFIG_INVALID', async () => {
    await withTempDir(async (dir) => {
      const runner = new Runner(migrate({}), dir);
      await rpcServer(runner, { pretty: false }, async () => ({ ok: true }));
      const path = socketPath(dir, runner.ipcSecret);
      const auth = rpcAuth(runner);
      try {
        await expect(
          rpcCall(
            'status',
            { __context: { configPath: 123 } },
            path,
            5_000,
            auth,
          ),
        ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });

        await expect(
          rpcCall('toString', {}, path, 5_000, auth),
        ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });

        await expect(
          rpcCall('constructor', {}, path, 5_000, auth),
        ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
      } finally {
        await runner.shutdown();
      }
    });
  });

  test('Runner.shutdown tolerates null JSON inside runner.pid', async () => {
    await withTempDir(async (dir) => {
      const runner = new Runner(migrate({}), dir);
      await writeFile(join(dir, 'runner.pid'), 'null');
      await expect(runner.shutdown()).resolves.toBeUndefined();
    });
  });
});

describe('FUZZ-010: Relay EIP-712 __proto__ and percent-encoded endpoint traversal', () => {
  test('rejects __proto__ in EIP-712 types and percent-encoded path traversal in Relay endpoints', () => {
    const payload = JSON.parse(
      JSON.stringify({
        signatureKind: 'eip712',
        domain: { name: 'Relay', version: '1', chainId: 42161 },
        primaryType: 'Authorize',
        message: { nonce: '1' },
      }).replace(
        '"primaryType"',
        '"types":{"__proto__":[{"name":"a","type":"uint256"}],"Authorize":[{"name":"nonce","type":"uint256"}]},"primaryType"',
      ),
    );
    expect(() =>
      validateRelaySignaturePayload(payload, { originChainId: 42161 }),
    ).toThrow(expect.objectContaining({ code: 'POLICY_REJECTED' }));

    for (const badEndpoint of [
      '/execute/%2e%2e%2fadmin',
      '/execute/%2e%2e/admin',
      '/execute/./admin',
      '/execute/%5cadmin',
      '/execute/%E0%A4%A',
    ])
      expect(() =>
        validateRelayEndpoint(badEndpoint, 'https://api.relay.link', 'post'),
      ).toThrow(expect.objectContaining({ code: 'POLICY_REJECTED' }));

    expect(() =>
      validateRelayEndpoint('/execute', 'not-a-url', 'post'),
    ).toThrow(expect.objectContaining({ code: 'POLICY_REJECTED' }));
  });
});

describe('FUZZ-011: resolveSecret prototype/file errors and eoaAccount scalar validation', () => {
  test('resolveSecret rejects env:toString, directories, missing files, and null bytes with CONFIG_INVALID', async () => {
    await expect(
      resolveSecret('env:toString', process.env),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    await expect(
      resolveSecret('env:constructor', process.env),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });

    await withTempDir(async (dir) => {
      const sub = join(dir, 'secret-dir');
      await mkdir(sub, { mode: 0o700 });
      await chmod(sub, 0o700);
      await expect(resolveSecret(`file:${sub}`)).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
      });
      await expect(
        resolveSecret(`file:${join(dir, 'missing.key')}`),
      ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
      await expect(resolveSecret('file:/tmp/bad\0path')).rejects.toMatchObject(
        { code: 'CONFIG_INVALID' },
      );
    });
  });

  test('prepareEoaAgent rejects out-of-range secp256k1 private keys with CONFIG_INVALID', async () => {
    for (const badKey of ['0x' + '00'.repeat(32), '0x' + 'ff'.repeat(32)]) {
      vi.stubEnv('BLOXWAP_BAD_SCALAR', badKey);
      try {
        await expect(
          prepareEoaAgent(
            migrate({ eoaKeyRef: 'env:BLOXWAP_BAD_SCALAR' }),
            null,
          ),
        ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
      } finally {
        vi.unstubAllEnvs();
      }
    }
  });
});

describe('FUZZ-012: lock timeout/pid overflow, nonce NaN safety, journal replay, logs, and paper store', () => {
  test('acquireFileLock rejects non-finite staleMs, pidLiveness handles int32 overflow, and nextNonce never bricks on NaN', async () => {
    expect(pidLiveness(2 ** 31)).toBe('dead');
    expect(pidLiveness(1e30)).toBe('dead');
    expect(pidLiveness(Number.POSITIVE_INFINITY)).toBe('dead');
    expect(parseLock(JSON.stringify({ pid: 2 ** 31, createdAt: 1 }), 1)).toBeNull();
    expect(parseLock('9999999999999999999999', 1)).toBeNull();

    await withTempDir(async (dir) => {
      const lockPath = join(dir, 'test.lock');
      for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1])
        await expect(
          acquireFileLock(lockPath, { staleMs: bad }),
        ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });

      const signer = '0x' + 'a'.repeat(40);
      await expect(
        nextNonce(signer, dir, () => Number.NaN),
      ).rejects.toMatchObject({ code: 'INTERNAL' });
      expect(await nextNonce(signer, dir, () => 2000)).toBe(2000);

      await writeFile(
        join(dir, `${signer}.json`),
        JSON.stringify(Number.MAX_SAFE_INTEGER),
      );
      await expect(
        nextNonce(signer, dir, () => 2000),
      ).rejects.toMatchObject({ code: 'INTERNAL' });
    });
  });

  test('appendOnce replay tolerates null lines, readLogs ignores corrupt/null lines, and PaperStore normalizes corrupt order results', async () => {
    await withTempDir(async (dir) => {
      const jpath = join(dir, 'journal.jsonl');
      await writeFile(jpath, 'null\n');
      const key = (await import('node:crypto'))
        .createHash('sha256')
        .update('ev-1')
        .digest('hex');
      await mkdir(`${jpath}.index`, { recursive: true });
      await writeFile(
        join(`${jpath}.index`, `${key}.json`),
        JSON.stringify({ offset: 0 }),
      );
      const created = await appendOnce(jpath, 'ev-1', async () => ({
        eventId: 'ev-1',
        ok: true,
      }));
      expect(created).toEqual({ eventId: 'ev-1', ok: true });

      const logDir = join(dir, 'logs');
      await mkdir(logDir, { recursive: true });
      await writeFile(
        join(logDir, 'runner.jsonl'),
        'null\n123\n{broken\n' +
          JSON.stringify({ level: 'info', time: '2026-01-01', msg: 'ok' }) +
          '\n',
      );
      expect(await readLogs({ directory: logDir })).toEqual([
        { level: 'info', time: '2026-01-01', msg: 'ok' },
      ]);

      const paperDir = join(dir, 'paper');
      const store = new PaperStore(paperDir, 10_000);
      const state = await store.load();
      const cloid = '0x' + '11'.repeat(16);
      const hash = (await import('node:crypto'))
        .createHash('sha256')
        .update(`${state.sessionId}:${cloid}`)
        .digest('hex');
      await mkdir(join(paperDir, 'order-results'), { recursive: true });
      await writeFile(
        join(paperDir, 'order-results', `${hash}.json`),
        JSON.stringify({ bad: true }),
      );
      await expect(store.orderResult(cloid)).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
      });
    });
  });
});

describe('FUZZ-013: error mappers and recursive traversals on cycles, BigInt, and null-prototype objects', () => {
  test('normalizeError and error mappers handle null-proto, cyclic, and BigInt inputs', () => {
    const nullProto = Object.create(null);
    expect(normalizeError(nullProto)).toMatchObject({ code: 'INTERNAL' });
    expect(normalizeError(Symbol('boom'))).toMatchObject({ code: 'INTERNAL' });

    const cyclic: Record<string, unknown> = { label: 'loop' };
    cyclic.self = cyclic;
    const mappedCycle = mapHyperliquidError(cyclic);
    expect(mappedCycle.code).toBe('UPSTREAM_ERROR');
    expect(() => JSON.stringify(mappedCycle.toJSON())).not.toThrow();

    const mappedBigInt = mapRelayError({ amount: 123n, message: 'failed' });
    expect(mappedBigInt.code).toBe('UPSTREAM_ERROR');
    expect(() => JSON.stringify(mappedBigInt.toJSON())).not.toThrow();

    expect(mapNetworkError(cyclic).code).toBe('NETWORK_ERROR');
  });

  test('assertSafeInput, responseOids, and requestDigest guard against cycles, deep nesting, and BigInt', () => {
    const cyclic: Record<string, unknown> = { resting: { oid: 7 } };
    cyclic.self = cyclic;
    expect(() => assertSafeInput(cyclic)).not.toThrow();
    expect(responseOids(cyclic)).toEqual([7]);
    expect(() => requestDigest(cyclic)).toThrow(
      expect.objectContaining({ code: 'CONFIG_INVALID' }),
    );
    expect(() => requestDigest({ amount: 1n })).toThrow(
      expect.objectContaining({ code: 'CONFIG_INVALID' }),
    );

    let deep: Record<string, unknown> = { v: 1 };
    for (let i = 0; i < 70; i++) deep = { next: deep };
    expect(() => assertSafeInput(deep)).toThrow(
      expect.objectContaining({ code: 'CONFIG_INVALID' }),
    );
    expect(() => requestDigest(deep)).toThrow(
      expect.objectContaining({ code: 'CONFIG_INVALID' }),
    );
    expect(responseOids(deep)).toEqual([]);
  });
});

describe('FUZZ-014: paper simulator math validation and paperExchange wire validation', () => {
  test('simulator math rejects invalid leverage/fee/timestamp with CONFIG_INVALID and clamps liquidationPx >= 0', () => {
    expect(() =>
      initialMargin(
        { coin: 'BTC', size: '1', entryPx: '100', leverage: { type: 'cross', value: 0 } },
        '100',
      ),
    ).toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }));
    expect(() =>
      initialMargin(
        { coin: 'BTC', size: '1', entryPx: '100', leverage: { type: 'cross', value: 0.5 } },
        '100',
      ),
    ).toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }));
    expect(() =>
      liquidationPx(
        { coin: 'BTC', size: '1', entryPx: '100', leverage: { type: 'cross', value: 0 } },
        40,
      ),
    ).toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }));
    expect(() =>
      liquidationPx(
        { coin: 'BTC', size: '1', entryPx: '100', leverage: { type: 'cross', value: 1 } },
        Number.NaN,
      ),
    ).toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }));

    const state = initialPaperState(10_000, 1000);
    expect(() =>
      applyFill(state, {
        coin: 'BTC',
        side: 'B',
        sz: '1',
        px: '100',
        taker: true,
        builderFee: Number.NaN,
        now: 1000,
      }),
    ).toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }));
    expect(() =>
      accrueFunding(state, { BTC: '0.001' }, { BTC: '100' }, Number.NaN),
    ).toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }));

    applyFill(state, {
      coin: 'BTC',
      side: 'B',
      sz: '1',
      px: '100',
      taker: true,
      builderFee: 0,
      now: 1000,
    });
    expect(() =>
      paperAccountState(
        state,
        { BTC: '100' },
        () => undefined as unknown as number,
      ),
    ).toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }));
  });

  test('paperExchange.order rejects non-positive size/price/triggerPx with INVALID_SIZE / INVALID_PRICE', async () => {
    await withTempDir(async (dir) => {
      const store = new PaperStore(dir, 10_000);
      const exchange = paperExchange(migrate({ mode: 'paper' }), store, {
        book: async () => ({
          bids: [{ px: '99', sz: '10' }],
          asks: [{ px: '101', sz: '10' }],
        }),
        marks: async () => ({ BTC: '100' }),
        fundingRates: async () => ({ BTC: '0' }),
        mids: async () => ({ BTC: '100' }),
        coinOfAsset: async () => 'BTC',
        maxLeverageOf: async () => 40,
      });
      await expect(
        exchange.order({
          orders: [
            { a: 0, b: true, p: '-10', s: '1', r: false, t: { limit: { tif: 'Gtc' } } },
          ],
          grouping: 'na',
        }),
      ).rejects.toMatchObject({ code: 'INVALID_PRICE' });
      await expect(
        exchange.order({
          orders: [
            { a: 0, b: true, p: '100', s: '0', r: false, t: { limit: { tif: 'Gtc' } } },
          ],
          grouping: 'na',
        }),
      ).rejects.toMatchObject({ code: 'INVALID_SIZE' });
      await expect(
        exchange.order({
          orders: [
            {
              a: 0,
              b: true,
              p: '100',
              s: '1',
              r: false,
              t: { trigger: { isMarket: false, triggerPx: '-5', tpsl: 'sl' } },
            },
          ],
          grouping: 'na',
        }),
      ).rejects.toMatchObject({ code: 'INVALID_PRICE' });
    });
  });
});

describe('FUZZ-015: inline --flag=a=b parsing and HTTP status preservation', () => {
  test('preserves multiple = characters in inline flags and keeps numeric HTTP status in jsonRequest', async () => {
    register('fuzz-echo', {
      description: 'echo',
      schema: z.object({ value: z.string() }),
      execute: async (input) => input,
    });
    try {
      const res = await dispatch(['fuzz-echo', '--value=file:/tmp/foo=bar=baz.key']);
      expect(res.body).toMatchObject({
        ok: true,
        data: { value: 'file:/tmp/foo=bar=baz.key' },
      });
    } finally {
      commands.delete('fuzz-echo');
    }

    await expect(
      jsonRequest(
        'https://api.example/test',
        { a: 1 },
        async () =>
          new Response(
            JSON.stringify({ status: 'err', message: 'upstream crash' }),
            { status: 500, headers: { 'content-type': 'application/json' } },
          ),
      ),
    ).rejects.toMatchObject({ status: 500, message: 'upstream crash' });
  });
});

describe('FUZZ-016: policy, QR, approval, quote, and expiry error normalization', () => {
  test('assertAgentTypedData rejects malformed structures with POLICY_REJECTED', () => {
    for (const bad of [
      null,
      { domain: null, types: null, message: null, primaryType: 'Agent' },
      {
        domain: {
          name: 'Exchange',
          version: '1',
          chainId: Object.create(null),
          verifyingContract: 123,
        },
        types: { Agent: [null, null] },
        primaryType: 'Agent',
        message: {},
      },
    ])
      expect(() => assertAgentTypedData(bad as never, 'testnet')).toThrow(
        expect.objectContaining({ code: 'POLICY_REJECTED' }),
      );
  });

  test('renderQr rejects empty/oversized input and unwritable paths with CONFIG_INVALID and creates missing parent dirs', async () => {
    await expect(renderQr('', { stderr: () => {} })).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
    });
    await expect(
      renderQr('x'.repeat(4000), { stderr: () => {} }),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });

    await withTempDir(async (dir) => {
      const nestedPath = join(dir, 'nested', 'dir', 'qr.png');
      const rendered = await renderQr('bloxwap:nested', {
        path: nestedPath,
        stderr: () => {},
      });
      expect(rendered.qrPath).toBe(nestedPath);
      expect((await stat(nestedPath)).isFile()).toBe(true);

      const blockingFile = join(dir, 'blocker');
      await writeFile(blockingFile, 'x');
      await expect(
        renderQr('bloxwap:blocked', {
          path: join(blockingFile, 'qr.png'),
          stderr: () => {},
        }),
      ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    });
  });

  test('validateApproval, submitFreshApproval, validateQuote, and expiryWarnings normalize Zod/Syntax errors to CONFIG_INVALID', async () => {
    expect(() => validateApproval('testnet', {} as never)).toThrow(
      expect.objectContaining({ code: 'CONFIG_INVALID' }),
    );

    const req: QuoteRequest = {
      user: '0x' + 'a'.repeat(40),
      recipient: '0x' + 'a'.repeat(40),
      originChainId: 42161,
      originCurrency: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
      amount: '10000000',
      destinationChainId: 1337,
      destinationCurrency: PERPS_USDC,
      useDepositAddress: true,
      tradeType: 'EXACT_INPUT',
    };
    expect(() => validateQuote({} as never, req, 6)).toThrow(
      expect.objectContaining({ code: 'CONFIG_INVALID' }),
    );

    await withTempDir(async (dir) => {
      const pendingPath = join(dir, 'pending.json');
      await writeFile(pendingPath, '{bad');
      await expect(
        submitFreshApproval(
          'testnet',
          pendingPath,
          {} as never,
          '0x' + '00'.repeat(65),
          async () => ({ action: {}, typedData: {} }),
        ),
      ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });

      const warnPath = join(dir, 'warnings.json');
      await writeFile(warnPath, JSON.stringify({ not: 'an array' }));
      await expect(
        expiryWarnings(
          migrate({
            agentExpiry: Date.now() + 86_400_000,
            masterAddress: '0x' + '1'.repeat(40),
            agentAddress: '0x' + '2'.repeat(40),
          }),
          { path: warnPath },
        ),
      ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    });
  });
});

describe('FUZZ-017: EIP712Domain override policy, trailing-blank journals, prototype lookups, CLI & runner hardening', () => {
  test('assertAgentTypedData and validateRelaySignaturePayload block EIP712Domain override attacks', () => {
    const validDomain = {
      name: 'Exchange',
      version: '1',
      chainId: 1337,
      verifyingContract:
        '0x0000000000000000000000000000000000000000' as `0x${string}`,
    };
    const agentFields = [
      { name: 'source', type: 'string' },
      { name: 'connectionId', type: 'bytes32' },
    ];
    // Stripped EIP712Domain override rejected
    expect(() =>
      assertAgentTypedData(
        {
          domain: validDomain,
          types: { EIP712Domain: [], Agent: agentFields },
          primaryType: 'Agent',
          message: { source: 'a', connectionId: '0x' + '11'.repeat(32) },
        },
        'mainnet',
      ),
    ).toThrow(expect.objectContaining({ code: 'POLICY_REJECTED' }));
    // Extra unknown type rejected
    expect(() =>
      assertAgentTypedData(
        {
          domain: validDomain,
          types: { Agent: agentFields, Evil: [] },
          primaryType: 'Agent',
          message: { source: 'a', connectionId: '0x' + '11'.repeat(32) },
        },
        'mainnet',
      ),
    ).toThrow(expect.objectContaining({ code: 'POLICY_REJECTED' }));
    // Exact standard 4-field Hyperliquid EIP712Domain accepted
    expect(() =>
      assertAgentTypedData(
        {
          domain: validDomain,
          types: {
            EIP712Domain: [
              { name: 'name', type: 'string' },
              { name: 'version', type: 'string' },
              { name: 'chainId', type: 'uint256' },
              { name: 'verifyingContract', type: 'address' },
            ],
            Agent: agentFields,
          },
          primaryType: 'Agent',
          message: { source: 'a', connectionId: '0x' + '11'.repeat(32) },
        },
        'mainnet',
      ),
    ).not.toThrow();

    const relayCtx = {
      originChainId: 42161,
      originCurrency: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
      amount: '100',
    };
    const relayBase = {
      signatureKind: 'eip712',
      domain: {
        name: 'USD Coin',
        version: '2',
        chainId: 42161,
        verifyingContract: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
      },
      primaryType: 'Permit',
      message: { value: '100' },
    };
    expect(() =>
      validateRelaySignaturePayload(
        {
          ...relayBase,
          types: { EIP712Domain: [], Permit: [{ name: 'value', type: 'uint256' }] },
        },
        relayCtx,
      ),
    ).toThrow(expect.objectContaining({ code: 'POLICY_REJECTED' }));
    expect(() =>
      validateRelaySignaturePayload(
        {
          ...relayBase,
          types: {
            EIP712Domain: [
              { name: 'name', type: 'string' },
              { name: 'version', type: 'string' },
              { name: 'chainId', type: 'uint256' },
              { name: 'verifyingContract', type: 'address' },
            ],
            Permit: [{ name: 'value', type: 'uint256' }],
          },
        },
        relayCtx,
      ),
    ).not.toThrow();
  });

  test('trailing blank lines preserve AuditStore & EventStore sequences and scientific fill fees normalize', async () => {
    await withTempDir(async (dir) => {
      const auditPath = join(dir, 'audit.jsonl');
      const auditStore = new AuditStore(auditPath);
      const a1 = await auditStore.append('order', { coin: 'BTC' });
      await appendFile(auditPath, '\n\n');
      const a2 = await new AuditStore(auditPath).append('order', { coin: 'ETH' });
      expect(a1.seq).toBe(1);
      expect(a2.seq).toBe(2);
      expect(a2.previousHash).toBe(a1.hash);

      const evPath = join(dir, 'events.jsonl');
      const evStore = new EventStore(evPath);
      const e1 = await evStore.append('runner_state', { ok: true });
      await appendFile(evPath, '\r\n\n');
      const e2 = await evStore.append('fill', { tid: 7, fee: '1e-7' });
      expect(e1.seq).toBe(1);
      expect(e2.seq).toBe(2);
      expect(e2.data).toMatchObject({ fee: '1e-7', feeUnits: '10' });
    });
  });

  test('paper/runner prototype lookups, negative ticks, bad cloids, rpc timeouts, meta overflow, config array, risk pending, and CLI edge cases fail safely', async () => {
    // Config array, meta overflow, negative pending risk, negative approval nonce
    expect(() => migrate([])).toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }));
    expect(() => roundSize('9'.repeat(400), 2)).toThrow(
      expect.objectContaining({ code: 'INVALID_SIZE' }),
    );
    expect(() => roundPrice('9'.repeat(400), 2)).toThrow(
      expect.objectContaining({ code: 'INVALID_PRICE' }),
    );
    expect(() =>
      evaluateRisk(
        migrate({ limits: { maxPositionNotional: 500 } }),
        { coin: 'BTC', side: 'buy', size: '10', price: '100', leverage: 1 },
        {
          positionSize: '0',
          dailyLoss: '0',
          openOrders: 0,
          marketMaxLeverage: 10,
          pendingBuySize: '-1000',
        },
      ),
    ).toThrow(expect.objectContaining({ code: 'POLICY_REJECTED' }));
    expect(() =>
      validateApproval('testnet', {
        action: {
          type: 'approveAgent',
          nonce: -1,
          hyperliquidChain: 'Testnet',
          signatureChainId: '0xa4b1',
        },
        typedData: {},
      }),
    ).toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }));

    // Paper prototype coin safety & negative tick rejection
    const state = initialPaperState(10_000, 1_000);
    for (const proto of ['toString', 'constructor', 'valueOf', '__proto__']) {
      expect(leverageOf(state, proto)).toEqual({ type: 'cross', value: 1 });
    }
    const protoState = {
      ...state,
      positions: [
        {
          coin: 'toString',
          size: '1',
          entryPx: '100',
          leverage: { type: 'cross' as const, value: 1 },
          realizedPnl: '0',
        },
      ],
    };
    expect(() => accountEquity(protoState, {})).toThrow(
      expect.objectContaining({ code: 'POLICY_REJECTED' }),
    );
    expect(() => accrueFunding(protoState, {}, {}, 2_000)).toThrow(
      expect.objectContaining({ code: 'POLICY_REJECTED' }),
    );
    expect(() => paperAccountState(protoState, {}, () => 10)).toThrow(
      expect.objectContaining({ code: 'POLICY_REJECTED' }),
    );
    restOrder(state, {
      coin: 'BTC',
      side: 'B',
      sz: '1',
      limitPx: '100',
      tif: 'Gtc',
      reduceOnly: false,
      now: 1_000,
    });
    expect(() =>
      matchOrders(state, 'BTC', { lastTradePx: '-1' }, null, 0, 1_000),
    ).toThrow(expect.objectContaining({ code: 'UPSTREAM_ERROR' }));

    // Runner & paper backend prototype subscription rejection
    const sdk = sdkBackend(migrate({}));
    const pb = paperBackend();
    try {
      expect(() => sdk.subscribe('toString', {}, () => {})).toThrow(
        expect.objectContaining({ code: 'CONFIG_INVALID' }),
      );
      expect(() => pb.subscribe('constructor', {}, () => {})).toThrow(
        expect.objectContaining({ code: 'CONFIG_INVALID' }),
      );
    } finally {
      await sdk.close();
      await pb.close();
    }

    // Non-CLI cloid in operationForFill returns null cleanly
    expect(
      await operationForFill('testnet:0x' + '1'.repeat(40), { cloid: 'external-id' }),
    ).toBeNull();

    // Invalid rpcCall timeouts throw CONFIG_INVALID instead of disabling timeout or RangeError
    for (const badTimeout of [-1, 0, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(
        rpcCall('health', {}, '/nonexistent-sock', badTimeout),
      ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    }

    // CLI router empty string value, raw numeric string IDs, global --flag=value, empty schema target, UTF-8 split stdin
    register('fuzz-flags', {
      description: 'flag echo',
      schema: z.object({
        coin: z.string().optional(),
        intentId: z.string().optional(),
      }),
      execute: async (input) => input,
    });
    try {
      expect(
        (await dispatch(['fuzz-flags', '--coin', '', '--intent-id', '12345', '--network=testnet']))
          .body,
      ).toMatchObject({
        ok: true,
        data: { coin: '', intentId: '12345' },
      });
      expect((await dispatch(['schema'])).body).toMatchObject({
        ok: false,
        code: 'CONFIG_INVALID',
      });
      // Multi-byte UTF-8 split across Buffer chunks in runCli stdin + outer catch envelope includes mode/paper
      const emoji = Buffer.from(JSON.stringify({ coin: '🚀' }), 'utf8');
      let out = '';
      await runCli({
        argv: ['fuzz-flags'],
        stdin: (async function* () {
          yield emoji.subarray(0, 12);
          yield emoji.subarray(12);
        })(),
        write: (c) => {
          out += c;
        },
        setExitCode: () => {},
      });
      expect(JSON.parse(out)).toMatchObject({ ok: true, data: { coin: '🚀' } });
    } finally {
      commands.delete('fuzz-flags');
    }
  });
});
