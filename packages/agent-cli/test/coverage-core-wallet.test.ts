import { createHash } from 'node:crypto';
import {
  chmod,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { describe, expect, test, vi } from 'vitest';
import { z } from 'zod';
import { configSchema, stateDir, type Config } from '../src/core/config.js';
import { Logger, redact } from '../src/core/logger.js';
import { MetaCache, roundPrice } from '../src/core/meta.js';
import { nextNonce } from '../src/core/nonce.js';
import {
  bindOrderIdentity,
  executionScope,
  orderRecord,
  reconcilePendingOrders,
  rejectedOrder,
  requestDigest,
  updateOrderRecord,
  type OrderRecord,
} from '../src/core/operations.js';
import { ensureReferral } from '../src/core/referral.js';
import { requestContext } from '../src/core/request-context.js';
import { retry } from '../src/core/retry.js';
import { evaluateRisk } from '../src/core/risk.js';
import { commands, dispatch, register, schemas } from '../src/core/router.js';
import {
  assertApprovedNetwork,
  checkRisk,
  dailyLossFromPortfolio,
  exchangeAction,
  requiredDailyLoss,
  servicesForMode,
  tradingServices,
  withTradeLock,
  type TradingServices,
} from '../src/core/trading.js';
import { AgentCliError, normalizeError } from '../src/errors/index.js';
import {
  mapHyperliquidError,
  mapNetworkError,
  mapRelayError,
} from '../src/errors/mappers.js';
import { Runner, setActiveRunner } from '../src/runner/lifecycle.js';
import {
  APPROVAL_MAX_AGE_MS,
  approval,
  approvalTemplate,
  newApproval,
  resolvePendingApproval,
  submitApproval,
  submitFreshApproval,
  validateApproval,
  type Approval,
  type PendingApproval,
} from '../src/wallet/approval.js';
import { eoaSigner, prepareEoaAgent } from '../src/wallet/eoa.js';
import { expiryWarnings } from '../src/wallet/expiry.js';
import { assertAgentTypedData } from '../src/wallet/policy.js';
import { resemblesSecret } from '../src/wallet/safety.js';
import { resolveSecret } from '../src/wallet/secret.js';
import { openSigner } from '../src/wallet/signer.js';
import { accountFixture, mockTrading } from './fixtures.js';

function jsonResponse(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeConfig(overrides: Partial<Config> = {}): Config {
  return configSchema.parse(overrides);
}

describe('core/logger coverage', () => {
  test('redacts inherited prototype props, ignores short env secrets, respects log level, uses default dirs/stderr, and rethrows non-ENOENT stat errors', async () => {
    const envKey = 'COV_SHORT_TOKEN';
    const prevEnv = process.env[envKey];
    process.env[envKey] = 'abc';
    try {
      expect(redact('abc value')).toBe('abc value');
    } finally {
      if (prevEnv === undefined) delete process.env[envKey];
      else process.env[envKey] = prevEnv;
    }

    const proto = { inheritedSecret: 'should-not-copy' };
    const withProto = Object.assign(Object.create(proto) as Record<string, unknown>, {
      own: 'keep',
    });
    expect(redact(withProto)).toEqual({ own: 'keep' });

    const dir = await mkdtemp(join(tmpdir(), 'cov-logger-'));
    try {
      const written: string[] = [];
      const filtered = new Logger({
        level: 'warn',
        directory: dir,
        stderr: (line) => written.push(line),
      });
      filtered.log('debug', 'filtered-debug');
      filtered.log('info', 'filtered-info');
      await filtered.flush();
      expect(written).toEqual([]);

      const stderrSpy = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      try {
        const defaultLogger = new Logger();
        defaultLogger.log('info', 'default-dir-and-stderr');
        await defaultLogger.flush();
        expect(stderrSpy).toHaveBeenCalled();
      } finally {
        stderrSpy.mockRestore();
      }

      const loopDir = join(dir, 'eloop');
      await mkdir(loopDir, { recursive: true, mode: 0o700 });
      await symlink('runner.jsonl', join(loopDir, 'runner.jsonl'));
      const failing = new Logger({
        directory: loopDir,
        stderr: () => {},
      });
      failing.log('info', 'will-fail-stat');
      await expect(failing.flush()).rejects.toMatchObject({ code: 'ELOOP' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('core/meta coverage', () => {
  test('deduplicates concurrent refresh, handles reentrant refresh replacement, validates metadata, lookupByAsset, and rounding errors', async () => {
    let resolveFirst!: (value: {
      universe: { name: string; szDecimals: number; maxLeverage: number }[];
    }) => void;
    const firstPromise = new Promise<{
      universe: { name: string; szDecimals: number; maxLeverage: number }[];
    }>((resolve) => {
      resolveFirst = resolve;
    });
    let fetches = 0;
    const cache = new MetaCache(async () => {
      fetches++;
      return firstPromise;
    }, 60_000);

    const p1 = cache.refresh();
    const p2 = cache.refresh();
    resolveFirst({
      universe: [{ name: 'BTC', szDecimals: 5, maxLeverage: 40 }],
    });
    await Promise.all([p1, p2]);
    expect(fetches).toBe(1);

    await expect(cache.lookup('UNKNOWN')).rejects.toMatchObject({
      code: 'UNKNOWN_MARKET',
    });
    expect((await cache.lookupByAsset(0)).name).toBe('BTC');
    await expect(cache.lookupByAsset(99)).rejects.toMatchObject({
      code: 'UNKNOWN_MARKET',
    });

    const staleCache = new MetaCache(
      async () => ({
        universe: [{ name: 'ETH', szDecimals: 4, maxLeverage: 25 }],
      }),
      0,
    );
    expect((await staleCache.lookupByAsset(0)).name).toBe('ETH');

    // Re-entrant refresh before `this.refreshing = run` completes covers `if (this.refreshing === run)` false branch.
    let reentrantCalls = 0;
    let releaseOuter!: () => void;
    const outerGate = new Promise<void>((resolve) => {
      releaseOuter = resolve;
    });
    let innerRefresh: Promise<void> | undefined;
    const reentrantCache = new MetaCache(() => {
      reentrantCalls++;
      if (reentrantCalls === 1) {
        innerRefresh = reentrantCache.refresh();
        return outerGate.then(() => ({
          universe: [{ name: 'BTC', szDecimals: 5, maxLeverage: 40 }],
        }));
      }
      return Promise.resolve({
        universe: [{ name: 'ETH', szDecimals: 4, maxLeverage: 20 }],
      });
    }, 60_000);
    const outerRefresh = reentrantCache.refresh();
    await innerRefresh;
    releaseOuter();
    await outerRefresh;
    expect(reentrantCalls).toBe(2);

    const invalidCases = [
      { universe: null as unknown as [] },
      { universe: [{ name: '', szDecimals: 2, maxLeverage: 10 }] },
      { universe: [{ name: 'BTC', szDecimals: -1, maxLeverage: 10 }] },
      { universe: [{ name: 'BTC', szDecimals: 7, maxLeverage: 10 }] },
      { universe: [{ name: 'BTC', szDecimals: 1.5, maxLeverage: 10 }] },
      { universe: [{ name: 'BTC', szDecimals: 2, maxLeverage: 0 }] },
      { universe: [{ name: 'BTC', szDecimals: 2, maxLeverage: 1.5 }] },
    ];
    for (const payload of invalidCases) {
      const bad = new MetaCache(async () => payload);
      await expect(bad.refresh()).rejects.toMatchObject({
        code: 'UPSTREAM_ERROR',
      });
    }

    expect(() => roundPrice('0', 2)).toThrow(AgentCliError);
    expect(() => roundPrice('abc', 2)).toThrow(/Price must be positive/);
  });
});

describe('core/nonce coverage', () => {
  test('rejects invalid signer address, corrupt JSON state, and invalid numeric state', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cov-nonce-'));
    try {
      await expect(nextNonce('not-an-address', dir)).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
        message: 'Invalid nonce signer',
      });

      const signer = '0x' + '1'.repeat(40);
      const filePath = join(dir, `${signer}.json`);
      await writeFile(filePath, '{corrupt', 'utf8');
      await expect(nextNonce(signer, dir)).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
        message: 'Corrupt nonce state',
      });

      await writeFile(filePath, JSON.stringify(-5), 'utf8');
      await expect(nextNonce(signer, dir)).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
        message: 'Invalid nonce state',
      });

      await writeFile(filePath, JSON.stringify(1.5), 'utf8');
      await expect(nextNonce(signer, dir)).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
        message: 'Invalid nonce state',
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('core/operations coverage', () => {
  test('covers array digest canonicalization, error schema validation, malformed records, rejectedOrder, and pending reconciliation paths', async () => {
    const d1 = requestDigest({
      items: [{ b: 1, a: 2 }, { c: undefined, d: 3 }],
    });
    const d2 = requestDigest({
      items: [{ a: 2, b: 1 }, { d: 3 }],
    });
    expect(d1).toBe(d2);

    const config = makeConfig({
      network: 'testnet',
      masterAddress: '0x' + '2'.repeat(40),
    });
    const scope = await executionScope(config);
    const scopeDir = join(
      stateDir(),
      'operations',
      createHash('sha256').update(scope).digest('hex'),
    );
    await mkdir(scopeDir, { recursive: true, mode: 0o700 });

    await expect(orderRecord(scope, 'bad-cloid')).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: 'Invalid order identity',
    });

    const cloidBadJson = '0x' + 'a'.repeat(32);
    await writeFile(join(scopeDir, `order-${cloidBadJson}.json`), '{bad', 'utf8');
    await expect(orderRecord(scope, cloidBadJson)).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: 'Invalid operation state',
    });

    const cloidBadErrType = '0x' + 'b'.repeat(32);
    await writeFile(
      join(scopeDir, `order-${cloidBadErrType}.json`),
      JSON.stringify({
        version: 1,
        scope,
        cloid: cloidBadErrType,
        intentId: 'i-err-type',
        requestHash: 'h',
        state: 'rejected',
        updatedAt: 1,
        error: { code: 123, message: 'bad', details: null, retryable: false },
      }),
      'utf8',
    );
    await expect(orderRecord(scope, cloidBadErrType)).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: 'Invalid operation state',
    });

    const cloidUnknownErrCode = '0x' + 'c'.repeat(32);
    await writeFile(
      join(scopeDir, `order-${cloidUnknownErrCode}.json`),
      JSON.stringify({
        version: 1,
        scope,
        cloid: cloidUnknownErrCode,
        intentId: 'i-err-code',
        requestHash: 'h',
        state: 'rejected',
        updatedAt: 1,
        error: {
          code: 'NOT_A_REAL_CODE',
          message: 'bad',
          details: null,
          retryable: false,
        },
      }),
      'utf8',
    );
    await expect(orderRecord(scope, cloidUnknownErrCode)).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: 'Invalid operation state',
    });

    const cloidValidRejected = '0x' + 'd'.repeat(32);
    const validRejectedRecord: OrderRecord = {
      version: 1,
      scope,
      cloid: cloidValidRejected,
      intentId: 'i-valid-rej',
      requestHash: 'h',
      state: 'rejected',
      updatedAt: 1,
      error: {
        code: 'POLICY_REJECTED',
        message: 'denied',
        details: { limit: 'x' },
        retryable: false,
      },
    };
    await writeFile(
      join(scopeDir, `order-${cloidValidRejected}.json`),
      JSON.stringify(validRejectedRecord),
      'utf8',
    );
    const loadedRejected = await orderRecord(scope, cloidValidRejected);
    expect(loadedRejected?.state).toBe('rejected');

    const mappedRejected = rejectedOrder(validRejectedRecord);
    expect(mappedRejected.code).toBe('POLICY_REJECTED');
    expect(mappedRejected.message).toBe('denied');
    const missingOutcome = rejectedOrder({
      ...validRejectedRecord,
      error: undefined,
    });
    expect(missingOutcome.code).toBe('INTERNAL');

    const cloidInconsistent = '0x' + 'e'.repeat(32);
    await writeFile(
      join(scopeDir, `order-${cloidInconsistent}.json`),
      JSON.stringify({
        version: 1,
        scope,
        cloid: cloidInconsistent,
        intentId: 'i-inconsistent',
        requestHash: 'h',
        state: 'rejected',
        updatedAt: 1,
      }),
      'utf8',
    );
    await expect(orderRecord(scope, cloidInconsistent)).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: 'Order record identity or outcome is inconsistent',
    });

    // Pending reconciliation: missing record
    const missingCloid = '0x' + 'f'.repeat(32);
    await writeFile(
      join(scopeDir, 'pending.json'),
      JSON.stringify([missingCloid]),
      'utf8',
    );
    await expect(
      reconcilePendingOrders(config, async () => null),
    ).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: 'Pending order record is missing',
    });

    // Pending reconciliation: submitting resolved via lookup -> complete
    const subInput: Record<string, unknown> = { coin: 'BTC', size: '1' };
    const subRec = await bindOrderIdentity(config, subInput);
    subRec.state = 'submitting';
    await updateOrderRecord(subRec);
    // Also add an already-complete record to pending.json to hit the non-submitting branch
    const doneInput: Record<string, unknown> = { coin: 'ETH', size: '2' };
    const doneRec = await bindOrderIdentity(config, doneInput);
    doneRec.state = 'complete';
    doneRec.result = { status: 'ok' };
    await updateOrderRecord(doneRec);
    await writeFile(
      join(scopeDir, 'pending.json'),
      JSON.stringify([subRec.cloid, doneRec.cloid]),
      'utf8',
    );
    await reconcilePendingOrders(config, async (cloid) => ({
      status: 'ok',
      cloid,
    }));
    const reconciled = await orderRecord(scope, subRec.cloid);
    expect(reconciled?.state).toBe('complete');
    expect(reconciled?.result).toEqual({ status: 'ok', cloid: subRec.cloid });
  });
});

describe('core/referral coverage', () => {
  test('validates masterAddress, returns existing referral, and sets referrer via exchange signer', async () => {
    await expect(ensureReferral(makeConfig())).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: 'Master address required',
    });

    const key = generatePrivateKey();
    const account = privateKeyToAccount(key);
    const masterAddress = '0x' + '3'.repeat(40);
    const envVar = 'COV_REFERRAL_KEY';
    process.env[envVar] = key;
    const prevFetch = globalThis.fetch;

    try {
      const config = makeConfig({
        network: 'testnet',
        approvedNetwork: 'testnet',
        masterAddress,
        agentAddress: account.address,
        eoaKeyRef: `env:${envVar}`,
        referralCode: 'BLOXWAP',
      });

      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          jsonResponse({ referredBy: { code: 'EXISTING' } }),
        ),
      );
      expect(await ensureReferral(config)).toEqual({
        referralCode: 'EXISTING',
        referralApplied: true,
      });

      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL | Request) => {
          const url = typeof input === 'string' ? input : input.toString();
          if (url.endsWith('/info')) return jsonResponse({ referredBy: null });
          return jsonResponse({
            status: 'ok',
            response: { type: 'default' },
          });
        }),
      );
      expect(await ensureReferral(config)).toEqual({
        referralCode: 'BLOXWAP',
        referralApplied: true,
      });
    } finally {
      vi.stubGlobal('fetch', prevFetch);
      delete process.env[envVar];
    }
  });
});

describe('core/retry coverage', () => {
  test('validates attempts and exercises default baseMs, random, and sleep callbacks', async () => {
    await expect(retry(async () => 1, { attempts: 0 })).rejects.toThrow(
      RangeError,
    );
    await expect(retry(async () => 1, { attempts: 1.5 })).rejects.toThrow(
      RangeError,
    );

    let calls = 0;
    const value = await retry(
      async () => {
        calls++;
        if (calls === 1) throw new AgentCliError('NETWORK_ERROR', 'transient');
        return 'ok';
      },
      { attempts: 2, maxMs: 1 },
    );
    expect(value).toBe('ok');
    expect(calls).toBe(2);
  });
});

describe('core/risk coverage', () => {
  test('covers negative decimal parsing, unbounded maxLeverage fallback, non-positive size/price, short reduceOnly, and legacy pending sizes', () => {
    const baseConfig = makeConfig({
      limits: { maxPositionNotional: 100_000 },
    });

    // config.limits.maxLeverage undefined -> uses Infinity fallback in fail()
    expect(() =>
      evaluateRisk(
        baseConfig,
        { coin: 'BTC', size: '1', price: '100', side: 'buy', leverage: 10 },
        {
          positionSize: '0',
          dailyLoss: '0',
          openOrders: 0,
          marketMaxLeverage: 5,
        },
      ),
    ).toThrow(/Risk limit: maxLeverage/);

    // size <= 0 or price <= 0
    expect(() =>
      evaluateRisk(
        baseConfig,
        { coin: 'BTC', size: '0', price: '100', side: 'buy', leverage: 1 },
        {
          positionSize: '0',
          dailyLoss: '0',
          openOrders: 0,
          marketMaxLeverage: 5,
        },
      ),
    ).toThrow(/positive size\/price/);
    expect(() =>
      evaluateRisk(
        baseConfig,
        { coin: 'BTC', size: '1', price: '0', side: 'buy', leverage: 1 },
        {
          positionSize: '0',
          dailyLoss: '0',
          openOrders: 0,
          marketMaxLeverage: 5,
        },
      ),
    ).toThrow(/positive size\/price/);

    // Short position with reduceOnly sell -> rejected
    expect(() =>
      evaluateRisk(
        baseConfig,
        {
          coin: 'BTC',
          size: '0.5',
          price: '100',
          side: 'sell',
          leverage: 1,
          reduceOnly: true,
        },
        {
          positionSize: '-1',
          dailyLoss: '0',
          openOrders: 0,
          marketMaxLeverage: 5,
        },
      ),
    ).toThrow(/reduceOnly/);

    // Short position with reduceOnly buy -> allowed (covers negative sign in effective)
    expect(
      evaluateRisk(
        baseConfig,
        {
          coin: 'BTC',
          size: '0.5',
          price: '100',
          side: 'buy',
          leverage: 1,
          reduceOnly: true,
        },
        {
          positionSize: '-1',
          dailyLoss: '0',
          openOrders: 0,
          marketMaxLeverage: 5,
        },
      ).allowed,
    ).toBe(true);

    // Legacy positive pendingSize (pendingBuySize undefined)
    expect(
      evaluateRisk(
        baseConfig,
        { coin: 'BTC', size: '1', price: '100', side: 'buy', leverage: 1 },
        {
          positionSize: '0',
          dailyLoss: '0',
          openOrders: 0,
          marketMaxLeverage: 5,
          pendingSize: '0.5',
        },
      ).allowed,
    ).toBe(true);

    // Legacy negative pendingSize (pendingSellSize undefined)
    expect(
      evaluateRisk(
        baseConfig,
        { coin: 'BTC', size: '1', price: '100', side: 'sell', leverage: 1 },
        {
          positionSize: '0',
          dailyLoss: '0',
          openOrders: 0,
          marketMaxLeverage: 5,
          pendingSize: '-0.5',
        },
      ).allowed,
    ).toBe(true);
  });
});

describe('core/router coverage', () => {
  test('covers non-ZodObject audited command registration, flags, schema --all, run --paper mode inference, and Zod/Syntax errors', async () => {
    const prevRevoke = commands.get('revoke');
    const prevRun = commands.get('run');
    const prevEcho = commands.get('cov-echo');
    try {
      // Non-ZodObject schema on an audited command covers both instanceof-false branches in register()
      register('revoke', {
        description: 'temp non-object',
        schema: z.record(z.string(), z.unknown()),
        execute: async (input) => input,
      });
      register('cov-echo', {
        description: 'echo',
        schema: z.object({
          reduceOnly: z.boolean().optional(),
          coin: z.string().optional(),
        }),
        execute: async (input) => input,
      });
      register('run', {
        description: 'temp run',
        schema: z.object({ paper: z.boolean().optional() }),
        execute: async (input, context) => ({ input, paper: context.paper }),
      });

      expect(() => schemas('nonexistent-cmd')).toThrow(/Unknown command/);

      const prettyHelp = await dispatch(['--pretty', '--live', 'help']);
      expect(prettyHelp.exitCode).toBe(0);
      expect(prettyHelp.context.pretty).toBe(true);
      expect(prettyHelp.context.paper).toBe(false);

      const missingConfig = await dispatch(['--config']);
      expect(missingConfig.exitCode).toBe(2);

      const flagsRes = await dispatch([
        'cov-echo',
        '--no-reduce-only',
        '--coin=BTC',
      ]);
      expect(flagsRes.exitCode).toBe(0);
      expect(flagsRes.body).toMatchObject({
        ok: true,
        data: { reduceOnly: false, coin: 'BTC' },
      });

      const allSchemas = await dispatch(['schema', '--all']);
      expect(allSchemas.exitCode).toBe(0);
      const singleSchemaWithAll = await dispatch([
        'schema',
        'cov-echo',
        '--all',
      ]);
      expect(singleSchemaWithAll.exitCode).toBe(0);

      const unknownCmd = await dispatch(['totally-unknown-cmd']);
      expect(unknownCmd.exitCode).toBe(2);

      const runPaper = await dispatch(['run', '--json', '{"paper":true}']);
      expect(runPaper.exitCode).toBe(0);
      expect(runPaper.body).toMatchObject({ ok: true, mode: 'paper', paper: true });

      const runLiveOverride = await dispatch([
        'run',
        '--live',
        '--json',
        '{"paper":true}',
      ]);
      expect(runLiveOverride.body).toMatchObject({ ok: true, mode: 'live' });

      const badNetwork = await dispatch(['--network', 'invalid', 'help']);
      expect(badNetwork.exitCode).toBe(2);
      expect(badNetwork.body).toMatchObject({
        ok: false,
        code: 'CONFIG_INVALID',
        message: 'Invalid JSON or flags',
      });

      const badJson = await dispatch(['--json', '{invalid', 'help']);
      expect(badJson.exitCode).toBe(2);
    } finally {
      if (prevRevoke) commands.set('revoke', prevRevoke);
      else commands.delete('revoke');
      if (prevRun) commands.set('run', prevRun);
      else commands.delete('run');
      if (prevEcho) commands.set('cov-echo', prevEcho);
      else commands.delete('cov-echo');
    }
  });
});

describe('core/trading coverage', () => {
  test('covers tradingServices, activeRunner guards, assertApprovedNetwork, withTradeLock scope mismatch, checkRisk edge cases, exchangeAction, and dailyLoss helpers', async () => {
    const key = generatePrivateKey();
    const account = privateKeyToAccount(key);
    const masterAddress = '0x' + '4'.repeat(40);
    const envVar = 'COV_TRADING_KEY';
    process.env[envVar] = key;
    const prevFetch = globalThis.fetch;

    const now = Date.now();
    const midnight = new Date(now);
    midnight.setUTCHours(0, 0, 0, 0);
    const midnightMs = midnight.getTime();

    const baseConfig = makeConfig({
      network: 'testnet',
      approvedNetwork: 'testnet',
      mode: 'live',
      masterAddress,
      agentAddress: account.address,
      eoaKeyRef: `env:${envVar}`,
    });

    try {
      // assertApprovedNetwork branches
      assertApprovedNetwork(makeConfig({ mode: 'paper' }));
      expect(() =>
        assertApprovedNetwork(makeConfig({ mode: 'live' })),
      ).toThrow(/not bound to a network/);
      expect(() =>
        assertApprovedNetwork(
          makeConfig({
            mode: 'live',
            network: 'mainnet',
            approvedNetwork: 'testnet',
          }),
        ),
      ).toThrow(/Network does not match/);

      // activeRunner mismatch on mode and signer address
      const runnerModeMismatch = new Runner(
        makeConfig({ ...baseConfig, mode: 'paper' }),
      );
      setActiveRunner(runnerModeMismatch);
      await expect(tradingServices(baseConfig)).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
      });

      const runnerSignerMismatch = new Runner(baseConfig);
      runnerSignerMismatch.signer = {
        address: ('0x' + '9'.repeat(40)) as `0x${string}`,
        signTypedData: async () => ('0x' + '0'.repeat(130)) as `0x${string}`,
      };
      setActiveRunner(runnerSignerMismatch);
      await expect(tradingServices(baseConfig)).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
      });

      // activeRunner matching signer
      const runnerMatching = new Runner(baseConfig);
      const realSigner = await openSigner(baseConfig);
      runnerMatching.signer = realSigner;
      setActiveRunner(runnerMatching);
      const servicesFromRunner = await tradingServices(baseConfig);
      expect(servicesFromRunner.exchange).toBeDefined();
      setActiveRunner(undefined);

      // servicesForMode live -> tradingServices (without activeRunner, uses openSigner)
      let orderStatusPayload: unknown = { status: 'unknownOid' };
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === 'string' ? input : input.toString();
          const body = init?.body
            ? (JSON.parse(String(init.body)) as { type?: string })
            : {};
          if (url.endsWith('/exchange')) {
            return jsonResponse({ status: 'ok', response: { type: 'default' } });
          }
          switch (body.type) {
            case 'meta':
              return jsonResponse({
                universe: [{ name: 'BTC', szDecimals: 5, maxLeverage: 40 }],
              });
            case 'clearinghouseState':
              return jsonResponse(accountFixture);
            case 'frontendOpenOrders':
              return jsonResponse([]);
            case 'allMids':
              return jsonResponse({ BTC: '20000' });
            case 'portfolio':
              return jsonResponse([
                [
                  'day',
                  {
                    pnlHistory: [
                      [midnightMs - 60_000, '10'],
                      [now, '8'],
                    ],
                  },
                ],
              ]);
            case 'activeAssetData':
              return jsonResponse({ leverage: { value: 5 } });
            case 'orderStatus':
              return jsonResponse(orderStatusPayload);
            default:
              return jsonResponse({});
          }
        }),
      );

      const liveServices = await servicesForMode(baseConfig);
      expect((await liveServices.market('BTC')).name).toBe('BTC');
      expect(await liveServices.state()).toEqual(accountFixture);
      expect(await liveServices.orders()).toEqual([]);
      expect(await liveServices.mids()).toEqual({ BTC: '20000' });
      expect(await liveServices.dailyLoss!()).toBe('2');
      expect(await liveServices.assetLeverage('BTC')).toBe(5);
      // Invoke exchange action to execute nonceManager callback () => nextNonce(signer.address)
      await liveServices.exchange.updateLeverage({
        asset: 0,
        isCross: true,
        leverage: 5,
      });

      // lookupOrderByCloid branches
      orderStatusPayload = null;
      expect(await liveServices.orderByCloid('0x' + '1'.repeat(32))).toBeNull();
      orderStatusPayload = { status: 'unknownOid' };
      expect(await liveServices.orderByCloid('0x' + '1'.repeat(32))).toBeNull();
      orderStatusPayload = { status: 'order', order: { oid: 42 } };
      expect(await liveServices.orderByCloid('0x' + '1'.repeat(32))).toEqual({
        status: 'ok',
        response: { type: 'order', data: { statuses: [{ oid: 42 }] } },
      });
      orderStatusPayload = { status: 'filled' };
      expect(await liveServices.orderByCloid('0x' + '1'.repeat(32))).toEqual({
        status: 'ok',
        response: { type: 'order', data: { statuses: [{ status: 'filled' }] } },
      });

      // Missing masterAddress branches in accountLeverage and lookupOrderByCloid
      const mutableCfg = makeConfig({ ...baseConfig });
      const servicesForNoMaster = await tradingServices(mutableCfg);
      mutableCfg.masterAddress = undefined;
      await expect(servicesForNoMaster.assetLeverage('BTC')).rejects.toMatchObject({
        code: 'POLICY_REJECTED',
      });
      await expect(
        servicesForNoMaster.orderByCloid('0x' + '1'.repeat(32)),
      ).rejects.toMatchObject({ code: 'AGENT_NOT_APPROVED' });

      // withTradeLock scope mismatch
      await expect(
        requestContext.run(
          { intentId: 'i1', scope: 'testnet:0x' + '8'.repeat(40) },
          () => withTradeLock(baseConfig, async () => 'never'),
        ),
      ).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
        message:
          'Execution account or paper session changed while the action was pending',
      });

      // checkRisk: missing mid & zero mid
      const noMidServices = mockTrading();
      noMidServices.mids = async () => ({});
      await expect(
        checkRisk(
          baseConfig,
          { coin: 'BTC', size: '0.001', price: '20000', side: 'buy', leverage: 1 },
          noMidServices,
        ),
      ).rejects.toMatchObject({
        code: 'POLICY_REJECTED',
        message: 'Current market valuation unavailable',
      });
      const zeroMidServices = mockTrading();
      zeroMidServices.mids = async () => ({ BTC: '0' });
      await expect(
        checkRisk(
          baseConfig,
          { coin: 'BTC', size: '0.001', price: '20000', side: 'buy', leverage: 1 },
          zeroMidServices,
        ),
      ).rejects.toMatchObject({ code: 'POLICY_REJECTED' });

      // checkRisk: open orders loop (buy > valuation, sell <= valuation, unknown side, ignored oid, other coin, reduceOnly) + dailyLoss path
      const orderLoopServices = mockTrading();
      orderLoopServices.dailyLoss = async () => '1';
      orderLoopServices.orders = async () => [
        {
          oid: 1,
          coin: 'BTC',
          side: 'B',
          sz: '0.002',
          limitPx: '25000',
          reduceOnly: false,
        },
        {
          oid: 2,
          coin: 'BTC',
          side: 'A',
          sz: '0.001',
          limitPx: '19000',
          reduceOnly: false,
        },
        {
          oid: 3,
          coin: 'BTC',
          side: 'X' as 'B',
          sz: '0.001',
          limitPx: '18000',
          reduceOnly: false,
        },
        {
          oid: 4,
          coin: 'BTC',
          side: 'B',
          sz: '0.001',
          limitPx: '21000',
          reduceOnly: true,
        },
        {
          oid: 5,
          coin: 'ETH',
          side: 'B',
          sz: '1',
          limitPx: '3000',
          reduceOnly: false,
        },
        {
          oid: 99,
          coin: 'BTC',
          side: 'B',
          sz: '10',
          limitPx: '99999',
          reduceOnly: false,
        },
      ];
      const riskWithDaily = makeConfig({
        ...baseConfig,
        limits: { dailyLoss: 50, maxPositionNotional: 100_000 },
      });
      expect(
        (
          await checkRisk(
            riskWithDaily,
            { coin: 'BTC', size: '0.001', price: '20000', side: 'buy', leverage: 1 },
            orderLoopServices,
            99,
          )
        ).allowed,
      ).toBe(true);

      // requireLeverage & accountLeverageFrom branches
      const noLevFn = {
        ...mockTrading(),
        assetLeverage: undefined,
      } as unknown as TradingServices;
      await expect(
        checkRisk(
          baseConfig,
          { coin: 'BTC', size: '0.001', price: '20000', side: 'buy', leverage: 1 },
          noLevFn,
        ),
      ).rejects.toMatchObject({ code: 'POLICY_REJECTED' });

      const zeroLev = mockTrading();
      zeroLev.assetLeverage = async () => 0;
      await expect(
        checkRisk(
          baseConfig,
          { coin: 'BTC', size: '0.001', price: '20000', side: 'buy', leverage: 1 },
          zeroLev,
        ),
      ).rejects.toMatchObject({
        code: 'POLICY_REJECTED',
        details: { actual: 0 },
      });

      const undefLev = mockTrading();
      undefLev.assetLeverage = async () => undefined as unknown as number;
      await expect(
        checkRisk(
          baseConfig,
          { coin: 'BTC', size: '0.001', price: '20000', side: 'buy', leverage: 1 },
          undefLev,
        ),
      ).rejects.toMatchObject({
        code: 'POLICY_REJECTED',
        details: { actual: null },
      });

      // exchangeAction branches: status === 'err', single-status rejected, ApiRequestError single-status rejected
      await expect(
        exchangeAction('order', async () => ({
          status: 'err',
          response: 'Insufficient margin',
        })),
      ).rejects.toMatchObject({ code: 'INSUFFICIENT_MARGIN' });

      await expect(
        exchangeAction('order', async () => ({
          status: 'ok',
          response: {
            data: { statuses: [{ error: 'Insufficient margin' }] },
          },
        })),
      ).rejects.toMatchObject({
        code: 'INSUFFICIENT_MARGIN',
        details: { outcome: 'rejected' },
      });

      const apiErrSingle = Object.assign(new Error('Insufficient margin'), {
        name: 'ApiRequestError',
        response: {
          response: { data: { statuses: [{ error: 'Insufficient margin' }] } },
        },
      });
      await expect(
        exchangeAction('order', async () => {
          throw apiErrSingle;
        }),
      ).rejects.toMatchObject({
        code: 'INSUFFICIENT_MARGIN',
        details: { outcome: 'rejected' },
      });

      // dailyLossFromPortfolio: negative starting/ending pnl and net profit -> '0'
      expect(
        dailyLossFromPortfolio(
          [
            [
              'day',
              {
                pnlHistory: [
                  [midnightMs - 10_000, '-10'],
                  [now, '-2'],
                ],
              },
            ],
          ],
          now,
        ),
      ).toBe('0');

      // requiredDailyLoss missing callback
      await expect(requiredDailyLoss(mockTrading())).rejects.toMatchObject({
        code: 'POLICY_REJECTED',
        message: 'Daily loss check unavailable',
      });
    } finally {
      setActiveRunner(undefined);
      vi.stubGlobal('fetch', prevFetch);
      delete process.env[envVar];
    }
  });
});

describe('errors/index and errors/mappers coverage', () => {
  test('covers retryable exitCode 75, non-Error normalizeError, and all mapper branches', () => {
    expect(new AgentCliError('NETWORK_ERROR', 'net').exitCode).toBe(75);
    expect(new AgentCliError('INTERNAL', 'err').exitCode).toBe(1);
    expect(new AgentCliError('CONFIG_INVALID', 'cfg').exitCode).toBe(2);

    const normalized = normalizeError('raw string');
    expect(normalized).toBeInstanceOf(AgentCliError);
    expect(normalized.code).toBe('INTERNAL');
    expect(normalized.message).toBe('raw string');

    // describe(undefined) -> 'Unknown upstream error'
    expect(mapHyperliquidError(undefined).message).toBe(
      'Unknown upstream error',
    );
    expect(mapRelayError(undefined).code).toBe('UPSTREAM_ERROR');

    // HttpRateLimitError
    class HttpRateLimitError extends Error {}
    expect(
      mapHyperliquidError(new HttpRateLimitError('slow down')).code,
    ).toBe('RATE_LIMIT');

    // TransportError / HttpRequestError branches
    class TransportError extends Error {}
    class HttpRequestError extends TransportError {
      constructor(
        message: string,
        readonly status?: number,
      ) {
        super(message);
      }
    }
    expect(
      mapHyperliquidError(new HttpRequestError('server fail', 503)).code,
    ).toBe('NETWORK_ERROR');
    expect(
      mapHyperliquidError(
        new HttpRequestError('Invalid JSON response from upstream', 400),
      ).code,
    ).toBe('NETWORK_ERROR');
    expect(
      mapHyperliquidError(new HttpRequestError('bad payload', 400)).code,
    ).toBe('UPSTREAM_ERROR');

    // TypeError fetch/network & socket error patterns
    expect(
      mapHyperliquidError(new TypeError('fetch failed')).code,
    ).toBe('NETWORK_ERROR');
    expect(
      mapHyperliquidError(new TypeError('unrelated type error')).code,
    ).toBe('UPSTREAM_ERROR');
    expect(mapHyperliquidError(new Error('read ECONNRESET')).code).toBe(
      'NETWORK_ERROR',
    );
    expect(mapNetworkError('timeout').code).toBe('NETWORK_ERROR');
  });
});

describe('wallet/approval coverage', () => {
  test('covers mainnet approvals, submitApproval validations, yParity < 27, non-string/undefined rejections, validateApproval, resolvePendingApproval, submitFreshApproval, and helpers', async () => {
    const master = privateKeyToAccount(generatePrivateKey());
    const agentAddress = '0x' + 'a'.repeat(40);
    const prevFetch = globalThis.fetch;
    const dir = await mkdtemp(join(tmpdir(), 'cov-approval-'));

    try {
      const mainnetAppr = approval(
        'mainnet',
        'approveAgent',
        { agentAddress, agentName: 'agent' },
        123,
      );
      expect(mainnetAppr.action.hyperliquidChain).toBe('Mainnet');
      validateApproval('mainnet', mainnetAppr);

      // Missing masterAddress on approvalTemplate / newApproval / submitApproval
      expect(() =>
        approvalTemplate(makeConfig(), 'approveAgent', { agentAddress }),
      ).toThrow(/Master address required/);
      await expect(
        newApproval(makeConfig(), 'approveAgent', { agentAddress }),
      ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });

      const unbound = approval(
        'testnet',
        'approveAgent',
        { agentAddress, agentName: 'agent' },
        123,
      );
      await expect(
        submitApproval('testnet', unbound, '0x' + '11'.repeat(65)),
      ).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
        message: 'Approval is not bound to a master address; regenerate it',
      });

      const bound: Approval = { ...unbound, masterAddress: master.address };
      await expect(
        submitApproval('testnet', bound, '0x1234'),
      ).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
        message: 'Expected 65-byte signature',
      });

      // Invalid ECDSA signature (all zeros) -> catch -> Invalid approval signature
      await expect(
        submitApproval('testnet', bound, '0x' + '00'.repeat(65)),
      ).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
        message: 'Invalid approval signature',
      });

      // Signature with yParity (0 or 1 -> recovery < 27) + non-string rejection object
      const realSig = await master.signTypedData(
        bound.typedData as Parameters<typeof master.signTypedData>[0],
      );
      const yParityByte = (parseInt(realSig.slice(-2), 16) - 27)
        .toString(16)
        .padStart(2, '0');
      const yParitySig = realSig.slice(0, -2) + yParityByte;

      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          jsonResponse({ status: 'err', response: { reason: 'rejected' } }),
        ),
      );
      await expect(
        submitApproval('testnet', bound, yParitySig),
      ).rejects.toMatchObject({
        code: 'UPSTREAM_ERROR',
        message: 'approveAgent failed: {"reason":"rejected"}',
      });

      // Undefined response.response + mutated missing action.type -> 'approval' & 'Unknown rejection'
      const mutableBound: Approval = {
        ...approval(
          'testnet',
          'approveAgent',
          { agentAddress, agentName: 'agent' },
          124,
        ),
        masterAddress: master.address,
      };
      const mutableSig = await master.signTypedData(
        mutableBound.typedData as Parameters<typeof master.signTypedData>[0],
      );
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => {
          delete mutableBound.action.type;
          return jsonResponse({ status: 'err' });
        }),
      );
      await expect(
        submitApproval('testnet', mutableBound, mutableSig),
      ).rejects.toMatchObject({
        code: 'UPSTREAM_ERROR',
        message: 'approval failed: Unknown rejection',
      });

      // validateApproval failure cases
      expect(() =>
        validateApproval('testnet', {
          ...bound,
          action: { ...bound.action, type: 'other' },
        }),
      ).toThrow(/Invalid approval identity/);
      expect(() =>
        validateApproval('testnet', {
          ...bound,
          typedData: { ...bound.typedData, primaryType: 'Tampered' },
        }),
      ).toThrow(/Approval action and typed data disagree/);

      // resolvePendingApproval: mainnet + template + stored reuse + missing stored.approval + corrupt stored file
      const pendingPath = join(dir, 'pending.json');
      const cfgMainnet = makeConfig({
        network: 'mainnet',
        masterAddress: master.address,
      });
      const template = approvalTemplate(cfgMainnet, 'approveAgent', {
        agentAddress,
        agentName: 'agent',
      });
      const firstPending = await resolvePendingApproval(
        pendingPath,
        async () =>
          ({
            ...approval(
              'mainnet',
              'approveAgent',
              { agentAddress, agentName: 'agent' },
              500,
            ),
            masterAddress: master.address,
          }),
        10_000,
        false,
        template,
      );
      const reusedPending = await resolvePendingApproval(
        pendingPath,
        async () => {
          throw new Error('should reuse stored approval');
        },
        10_001,
        false,
        template,
      );
      expect(reusedPending).toEqual(firstPending);

      // Stored JSON with no `.approval` key -> regenerates
      await writeFile(pendingPath, JSON.stringify({}), 'utf8');
      const regenerated = await resolvePendingApproval(
        pendingPath,
        async () =>
          ({
            ...approval(
              'mainnet',
              'approveAgent',
              { agentAddress, agentName: 'agent' },
              501,
            ),
            masterAddress: master.address,
          }),
        10_002,
      );
      expect(regenerated.approval.action.nonce).toBe(501);

      // Corrupt stored JSON -> CONFIG_INVALID
      await writeFile(pendingPath, '{bad', 'utf8');
      await expect(
        resolvePendingApproval(pendingPath, async () => bound, 10_003),
      ).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
        message: 'Invalid pending approval',
      });

      // submitFreshApproval: changed payload, expired payload, and non-nonce error rethrow
      const freshPath = join(dir, 'fresh.json');
      const validPending = await resolvePendingApproval(
        freshPath,
        async () => bound,
        Date.now(),
      );
      const staleCopy: PendingApproval = {
        ...validPending,
        createdAt: validPending.createdAt - 1,
      };
      await expect(
        submitFreshApproval(
          'testnet',
          freshPath,
          staleCopy,
          realSig,
          async () => bound,
        ),
      ).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
        message: 'Approval changed; sign the current payload',
      });

      // Non-nonce error rethrown on line 266
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          jsonResponse({ status: 'err', response: 'ordinary rejection' }),
        ),
      );
      await expect(
        submitFreshApproval(
          'testnet',
          freshPath,
          validPending,
          realSig,
          async () => bound,
        ),
      ).rejects.toMatchObject({
        code: 'UPSTREAM_ERROR',
        message: 'approveAgent failed: ordinary rejection',
      });

      // Expired payload regenerated and rejected
      const expiredPending = await resolvePendingApproval(
        freshPath,
        async () => bound,
        Date.now() - APPROVAL_MAX_AGE_MS - 1_000,
        true,
      );
      await expect(
        submitFreshApproval(
          'testnet',
          freshPath,
          expiredPending,
          realSig,
          async () =>
            ({
              ...approval(
                'testnet',
                'approveAgent',
                { agentAddress, agentName: 'agent' },
                999,
              ),
              masterAddress: master.address,
            }),
        ),
      ).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
        message: 'Approval payload expired; sign the regenerated payload',
      });
    } finally {
      vi.stubGlobal('fetch', prevFetch);
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('wallet/eoa, expiry, policy, safety, secret, and signer coverage', () => {
  test('wallet/eoa missing keyRef, invalid key format, and missing agentAddress', async () => {
    await expect(
      prepareEoaAgent(makeConfig(), null),
    ).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message:
        'Set eoaKeyRef to an env: or file: reference for your own EOA agent key',
    });

    const envVar = 'COV_BAD_EOA_KEY';
    process.env[envVar] = 'not-a-hex-key';
    try {
      await expect(
        prepareEoaAgent(makeConfig({ eoaKeyRef: `env:${envVar}` }), null),
      ).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
        message: 'EOA key reference must resolve to a 32-byte hexadecimal key',
      });
    } finally {
      delete process.env[envVar];
    }

    await expect(eoaSigner(makeConfig())).rejects.toMatchObject({
      code: 'AGENT_NOT_APPROVED',
      message: 'Initialize EOA agent first',
    });
  });

  test('wallet/expiry covers missing expiry, no due warnings, default options/emit, and corrupt state error', async () => {
    expect(await expiryWarnings(makeConfig())).toEqual([]);
    expect(
      await expiryWarnings(
        makeConfig({ agentExpiry: Date.now() + 90 * 86_400_000 }),
      ),
    ).toEqual([]);

    const dueConfig = makeConfig({
      masterAddress: '0x' + '5'.repeat(40),
      agentAddress: '0x' + '6'.repeat(40),
      agentExpiry: Date.now() + 2 * 86_400_000,
    });
    const emitted = await expiryWarnings(dueConfig);
    expect(emitted.length).toBeGreaterThan(0);

    const dir = await mkdtemp(join(tmpdir(), 'cov-expiry-'));
    try {
      const corruptPath = join(dir, 'warnings.json');
      await writeFile(corruptPath, '{corrupt', 'utf8');
      await expect(
        expiryWarnings(dueConfig, { path: corruptPath }),
      ).rejects.toThrow(SyntaxError);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('wallet/policy covers unexpected domain key and mainnet source check', () => {
    const validMainnet = {
      domain: {
        name: 'Exchange',
        version: '1',
        chainId: 1337,
        verifyingContract:
          '0x0000000000000000000000000000000000000000' as `0x${string}`,
      },
      types: {
        Agent: [
          { name: 'source', type: 'string' },
          { name: 'connectionId', type: 'bytes32' },
        ],
      },
      primaryType: 'Agent',
      message: { source: 'a', connectionId: '0x' + 'ab'.repeat(32) },
    };
    assertAgentTypedData(validMainnet, 'mainnet');

    expect(() =>
      assertAgentTypedData(
        {
          ...validMainnet,
          domain: {
            ...validMainnet.domain,
            salt: '0x' + '00'.repeat(32),
          } as typeof validMainnet.domain,
        },
        'mainnet',
      ),
    ).toThrow(/Agent signer only accepts/);
  });

  test('wallet/safety covers >= 12 non-mnemonic tokens returning false', () => {
    expect(
      resemblesSecret(
        'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu',
      ),
    ).toBe(false);
  });

  test('wallet/secret covers missing ref, missing env, unknown scheme, file mode 0600, insecure mode, and win32 platform bypass', async () => {
    await expect(resolveSecret(undefined)).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: 'Missing secret reference',
    });
    await expect(resolveSecret('env:MISSING_KEY', {})).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: 'Secret unavailable',
    });
    await expect(resolveSecret('vault:foo')).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: 'Secret unavailable',
    });

    const dir = await mkdtemp(join(tmpdir(), 'cov-secret-'));
    const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    try {
      const secretFile = join(dir, 'agent.key');
      await writeFile(secretFile, '  super-secret-value  \n', { mode: 0o600 });
      await chmod(secretFile, 0o600);
      expect(await resolveSecret(`file:${secretFile}`)).toBe(
        'super-secret-value',
      );

      await chmod(secretFile, 0o644);
      await expect(resolveSecret(`file:${secretFile}`)).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
        message: 'Secret file must have mode 0600',
      });

      Object.defineProperty(process, 'platform', {
        value: 'win32',
        configurable: true,
      });
      expect(await resolveSecret(`file:${secretFile}`)).toBe(
        'super-secret-value',
      );
    } finally {
      if (origPlatform)
        Object.defineProperty(process, 'platform', origPlatform);
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('wallet/signer covers both live and paper mode', async () => {
    const key = generatePrivateKey();
    const account = privateKeyToAccount(key);
    const envVar = 'COV_SIGNER_KEY';
    process.env[envVar] = key;
    try {
      const liveSigner = await openSigner(
        makeConfig({
          mode: 'live',
          network: 'testnet',
          approvedNetwork: 'testnet',
          agentAddress: account.address,
          eoaKeyRef: `env:${envVar}`,
        }),
      );
      expect(liveSigner.address).toBe(account.address);

      const paperSigner = await openSigner(
        makeConfig({
          mode: 'paper',
          network: 'testnet',
          agentAddress: account.address,
          eoaKeyRef: `env:${envVar}`,
        }),
      );
      expect(paperSigner.address).toBe(account.address);
    } finally {
      delete process.env[envVar];
    }
  });
});
