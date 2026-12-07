import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { collateralBalance } from '../src/core/account.js';
import {
  AuditStore,
  auditFill,
  auditedAction,
  decisionAudit,
  intentForFill,
  readAudit,
  signatureAudit,
  verifyAudit,
  type AuditEntry,
} from '../src/core/audit.js';
import { approvedBuilder, builderRate } from '../src/core/builder.js';
import {
  accountLockPath,
  assertApprovalIdentity,
  bindApproval,
  configSource,
  copyAgentFields,
  loadConfig,
  migrate,
  refreshConfig,
  saveConfig,
  setConfigOverrides,
  updateConfig,
} from '../src/core/config.js';
import { hlEndpoint, hlInfo, jsonRequest } from '../src/core/http.js';
import {
  bindOrderCloid,
  cloidForIntent,
  entryOwnsOid,
  newCloid,
  responseOids,
  type IntentCarrier,
} from '../src/core/idempotency.js';
import {
  MAX_JOURNAL_RECORD_BYTES,
  appendJournal,
  appendOnce,
  journalTail,
  repairTornTail,
} from '../src/core/journal.js';
import {
  acquireFileLock,
  holderState,
  parseLock,
  pidLiveness,
  readLock,
  withFileLock,
} from '../src/core/lock.js';
import { requestContext } from '../src/core/request-context.js';

const ADDR_A = '0x' + 'a'.repeat(40);
const ADDR_B = '0x' + 'b'.repeat(40);
const ADDR_C = '0x' + 'c'.repeat(40);

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'bloxwap-cov-a-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function waitForClaimCount(claimsDir: string, expected: number) {
  for (let i = 0; i < 200; i++) {
    try {
      const files = (await readdir(claimsDir)).filter((name) =>
        name.endsWith('.json'),
      );
      if (files.length >= expected) return;
    } catch {
      /* directory not yet created */
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${expected} claims in ${claimsDir}`);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('core/account', () => {
  test('collateralBalance subtracts unrealized PnL and defaults missing positions', () => {
    expect(
      collateralBalance({
        marginSummary: { accountValue: '100' },
      }),
    ).toBe('100');
    expect(
      collateralBalance({
        marginSummary: { accountValue: '100.5' },
        assetPositions: [
          { position: { unrealizedPnl: '12.25' } },
          { position: { unrealizedPnl: '-2' } },
        ],
      }),
    ).toBe('90.25');
  });
});

describe('core/audit', () => {
  test('readAudit returns empty for missing file and rethrows non-ENOENT errors', async () => {
    await withTempDir(async (dir) => {
      expect(await readAudit(join(dir, 'missing.jsonl'))).toEqual([]);
      const bad = join(dir, 'bad.jsonl');
      await writeFile(bad, '{not-json}\n');
      await expect(readAudit(bad)).rejects.toThrow();
    });
  });

  test('verifyAudit detects sequence gaps, previousHash mismatches, and payload tampering', async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, 'audit.jsonl');
      const store = new AuditStore(path);
      const first = await store.append('intent', { x: 1 }, { intentId: 'i1' });
      const second = await store.append(
        'response',
        { x: 2 },
        { intentId: 'i1' },
      );
      expect(verifyAudit([first, second])).toBe(true);

      expect(() => verifyAudit([{ ...first, seq: 2 }])).toThrow(
        'Audit chain integrity failure',
      );
      expect(() =>
        verifyAudit([{ ...first, previousHash: 'f'.repeat(64) }]),
      ).toThrow('Audit chain integrity failure');
      expect(() => verifyAudit([{ ...first, data: { x: 999 } }])).toThrow(
        'Audit chain integrity failure',
      );
    });
  });

  test('AuditStore reloads tail from disk, rejects corrupted tail hash, repairs valid torn tail, replays eventId, and flushes', async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, 'audit.jsonl');
      const firstStore = new AuditStore(path);
      // Append without metadata outside requestContext exercises fallback { intentId: randomUUID() }.
      const first = await firstStore.append('custom', { a: 1 });
      expect(first.seq).toBe(1);
      await firstStore.flush();

      // Fresh AuditStore loads existing tail from disk (repaired.tail truthy, valid hash).
      const secondStore = new AuditStore(path);
      const second = await secondStore.append(
        'event',
        { b: 2 },
        { intentId: 'i2', eventId: 'evt-1' },
      );
      expect(second.seq).toBe(2);
      expect(second.previousHash).toBe(first.hash);

      // Append a third record so head advances past seq 2, then replay eventId 'evt-1'.
      const third = await secondStore.append(
        'event',
        { c: 3 },
        { intentId: 'i3' },
      );
      expect(third.seq).toBe(3);
      const replayed = await secondStore.append(
        'event',
        { b: 2 },
        { intentId: 'i2', eventId: 'evt-1' },
      );
      expect(replayed.seq).toBe(2);

      // Write a valid JSON audit line WITHOUT a trailing newline so repairTornTail sets repaired=true, quarantine=undefined.
      const tornPath = join(dir, 'torn-valid.jsonl');
      const tornStore = new AuditStore(tornPath);
      const validEntry = await tornStore.append(
        'intent',
        { ok: true },
        { intentId: 't1' },
      );
      await writeFile(tornPath, JSON.stringify(validEntry));
      const repairedStore = new AuditStore(tornPath);
      const afterRepair = await repairedStore.append(
        'after',
        { ok: true },
        { intentId: 't2' },
      );
      const repairedEntries = await readAudit(tornPath);
      expect(repairedEntries.map((entry) => entry.stage)).toEqual([
        'intent',
        'journal_repaired',
        'after',
      ]);
      expect(repairedEntries[1].data).toEqual({ quarantine: null });
      expect(afterRepair.seq).toBe(3);

      // Corrupted hash on existing tail causes append to reject (also covers pending .catch(() => {})).
      const corruptPath = join(dir, 'corrupt-hash.jsonl');
      const badEntry: AuditEntry = {
        ...first,
        hash: 'a'.repeat(64),
      };
      await writeFile(corruptPath, JSON.stringify(badEntry) + '\n');
      const corruptStore = new AuditStore(corruptPath);
      await expect(
        corruptStore.append('next', { z: 1 }, { intentId: 'bad' }),
      ).rejects.toMatchObject({
        code: 'INTERNAL',
        message: 'Audit chain integrity failure',
      });
      await corruptStore.flush();
    });
  });

  test('auditedAction applies routingContext network, logs signature/decision, and handles failures', async () => {
    await withTempDir(async (dir) => {
      const cfgPath = join(dir, 'config.json');
      await saveConfig({ network: 'testnet', mode: 'paper' }, cfgPath);

      // Outside requestContext, signatureAudit and decisionAudit are no-ops.
      await signatureAudit('sig-outside');
      await decisionAudit({ allowed: true });

      const liveCfgPath = join(dir, 'live-config.json');
      await saveConfig(
        { network: 'testnet', mode: 'live', masterAddress: ADDR_A },
        liveCfgPath,
      );
      const liveResult = await auditedAction(
        'custom_action',
        { intentId: 'intent-net', cloid: '0xcloid1' },
        async () => {
          expect(requestContext.getStore()?.scope).toContain('mainnet');
          await signatureAudit('sig-inside');
          await decisionAudit({ allowed: true });
          return { done: true };
        },
        { configPath: liveCfgPath, network: 'mainnet' },
      );
      expect(liveResult).toEqual({ done: true });

      const result = await auditedAction(
        'custom_action',
        { intentId: 'intent-paper', cloid: '0xcloid2' },
        async () => {
          expect(requestContext.getStore()?.mode).toBe('paper');
          return { done: true };
        },
        { configPath: cfgPath, network: 'mainnet', paper: true },
      );
      expect(result).toEqual({ done: true });

      await expect(
        auditedAction(
          'failing_action',
          { intentId: 'intent-fail' },
          async () => {
            throw new Error('boom');
          },
          { configPath: cfgPath, paper: true },
        ),
      ).rejects.toThrow('boom');
    });
  });

  test('intentForFill matches cloid and response oid, and auditFill falls back to fill.cloid', async () => {
    const entries: AuditEntry[] = [
      {
        seq: 1,
        timestamp: new Date().toISOString(),
        intentId: 'intent-cloid',
        cloid: '0xmatchcloid',
        stage: 'intent',
        data: {},
        previousHash: '0'.repeat(64),
        hash: '1'.repeat(64),
      },
      {
        seq: 2,
        timestamp: new Date().toISOString(),
        intentId: 'intent-oid',
        stage: 'response',
        data: { result: { statuses: [{ resting: { oid: 777 } }] } },
        previousHash: '1'.repeat(64),
        hash: '2'.repeat(64),
      },
    ];
    expect(intentForFill(entries, { cloid: '0xmatchcloid' })?.intentId).toBe(
      'intent-cloid',
    );
    expect(intentForFill(entries, { oid: 777 })?.intentId).toBe('intent-oid');
    expect(intentForFill(entries, { oid: 999, cloid: '0xother' })).toBeUndefined();

    // Unlinked fill with string cloid exercises cond-expr arm 0 in auditFill.
    await auditFill(
      { oid: 987654, cloid: '0xunlinked', eventId: 'fill-unlinked-1' },
      'paper',
    );
    await auditFill({ oid: 987655, cloid: 42 }, 'paper');
  });
});

describe('core/builder', () => {
  test('approvedBuilder validates address, fee, masterAddress, and default fetchMaximum', async () => {
    const base = migrate({
      network: 'testnet',
      masterAddress: ADDR_A,
      builder: { address: ADDR_B, fee: 25 },
    });
    expect(builderRate(base)).toBe('0.025%');

    // Missing address with positive fee throws CONFIG_INVALID.
    await expect(
      approvedBuilder({ ...base, builder: { address: '', fee: 10 } }),
    ).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: 'Builder address is required for a fee',
    });

    // Missing address with non-zero falsy fee (NaN) returns undefined.
    expect(
      await approvedBuilder({
        ...base,
        builder: { address: '', fee: Number.NaN },
      }),
    ).toBeUndefined();

    // Missing masterAddress throws AGENT_NOT_APPROVED.
    await expect(
      approvedBuilder({ ...base, masterAddress: undefined }),
    ).rejects.toMatchObject({
      code: 'AGENT_NOT_APPROVED',
      message: 'Master address missing',
    });

    // Default fetchMaximum calls hlInfo via fetch.
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify(50), { status: 200 }));
    expect(await approvedBuilder(base)).toEqual({
      b: ADDR_B.toLowerCase(),
      f: 25,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe('core/config', () => {
  test('migrate rejects >18 decimal places and non-object inputs', () => {
    expect(() => migrate({ limits: { maxNotional: 1e-19 } })).toThrow(
      'Invalid config',
    );
    expect(() => migrate(null)).toThrow('Invalid config');
    expect(() => migrate('not-an-object')).toThrow('Invalid config');
  });

  test('setConfigOverrides, configSource, accountLockPath, bindApproval, copyAgentFields, assertApprovalIdentity', () => {
    const orphan = migrate({});
    expect(configSource(orphan)).toBeUndefined();
    // Orphan config not tracked in WeakMap exercises false branch of `if (source)`.
    setConfigOverrides(orphan, { network: 'mainnet' });
    expect(configSource(orphan)).toBeUndefined();

    expect(accountLockPath({ mode: 'paper', network: 'testnet' })).toContain(
      join('paper', 'state.json.lock'),
    );
    expect(accountLockPath({ mode: 'live', network: 'testnet' })).toContain(
      'trade-testnet-default.lock',
    );
    expect(
      accountLockPath({
        mode: 'live',
        network: 'mainnet',
        masterAddress: ADDR_A,
      }),
    ).toContain(`trade-mainnet-${ADDR_A.toLowerCase()}.lock`);

    expect(() => bindApproval(migrate({}))).toThrow(
      'Approval identity is incomplete',
    );
    expect(() =>
      bindApproval(migrate({ masterAddress: ADDR_A })),
    ).toThrow('Approval identity is incomplete');
    expect(() =>
      bindApproval(migrate({ masterAddress: ADDR_A, agentAddress: ADDR_B })),
    ).toThrow('Approval identity is incomplete');

    const sourceCfg = migrate({
      network: 'testnet',
      masterAddress: ADDR_A,
      agentAddress: ADDR_B,
      agentExpiry: Date.now() + 60_000,
      eoaKeyRef: 'env:TEST_KEY',
      agentName: 'bot',
    });
    const targetCfg = migrate({ network: 'testnet', masterAddress: ADDR_A });
    copyAgentFields(targetCfg, sourceCfg);
    expect(targetCfg.approved).toBe(true);
    expect(targetCfg.approval?.agentAddress).toBe(ADDR_B);
    assertApprovalIdentity(targetCfg);
  });

  test('refreshConfig handles mode flips, network overrides, and identity changes', async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, 'config.json');
      await saveConfig(
        { network: 'testnet', mode: 'live', masterAddress: ADDR_A },
        path,
      );

      // Config with no recorded source is returned unchanged.
      const standalone = migrate({});
      expect(await refreshConfig(standalone)).toBe(standalone);

      // Network override persists across refreshConfig.
      const withOverride = await loadConfig(path, {});
      setConfigOverrides(withOverride, { network: 'mainnet' });
      withOverride.network = 'mainnet';
      await refreshConfig(withOverride);
      expect(withOverride.network).toBe('mainnet');

      // Mode mismatch without savedMode flip triggers identity change error.
      const modeMismatch = await loadConfig(path, {});
      modeMismatch.mode = 'paper';
      await expect(refreshConfig(modeMismatch)).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
        message: 'Account identity changed while the command was pending',
      });

      // Master address changed on disk triggers identity change error.
      const masterMismatch = await loadConfig(path, {});
      await saveConfig(
        {
          ...masterMismatch,
          masterAddress: ADDR_C,
        },
        path,
      );
      await expect(refreshConfig(masterMismatch)).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
        message: 'Account identity changed while the command was pending',
      });

      // Saved mode changed on disk triggers savedMode mismatch error.
      const beforeFlip = await loadConfig(path, {});
      await saveConfig({ ...beforeFlip, mode: 'paper' }, path);
      await expect(refreshConfig(beforeFlip)).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
        message:
          'Saved mode changed while the command was pending; retry with the intended mode',
      });
    });
  });

  test('updateConfig handles missing file, concurrent deletion, concurrent revision change, and unapproved update', async () => {
    await withTempDir(async (dir) => {
      const missingPath = join(dir, 'missing.json');
      await expect(updateConfig(missingPath, () => {})).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
        message: 'Config is missing',
      });

      // Unapproved config update hits the false branch of `if (next.approved && next.approval)`.
      const cfgPath = join(dir, 'config.json');
      const saved = await saveConfig(
        { network: 'testnet', mode: 'live', masterAddress: ADDR_A },
        cfgPath,
      );
      const updated = await updateConfig(cfgPath, (cfg) => {
        cfg.referralCode = 'UPDATED';
      });
      expect(updated.revision).toBe(saved.revision + 1);
      expect(updated.referralCode).toBe('UPDATED');

      // Concurrent revision bump while updateConfig waits on `${cfgPath}.lock`.
      const lockPath = `${cfgPath}.lock`;
      const claimsDir = `${lockPath}.claims`;
      const lease1 = await acquireFileLock(lockPath);
      const pendingBump = updateConfig(cfgPath, (cfg) => {
        cfg.referralCode = 'STALE';
      });
      try {
        await waitForClaimCount(claimsDir, 2);
        const onDisk = JSON.parse(await readFile(cfgPath, 'utf8')) as {
          revision: number;
        };
        await writeFile(
          cfgPath,
          JSON.stringify({ ...onDisk, revision: onDisk.revision + 1 }),
        );
      } finally {
        await lease1.release();
      }
      await expect(pendingBump).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
        message: 'Config changed concurrently',
      });

      // Concurrent deletion while updateConfig waits on `${cfgPath}.lock`.
      const lease2 = await acquireFileLock(lockPath);
      const pendingDelete = updateConfig(cfgPath, (cfg) => {
        cfg.referralCode = 'GONE';
      });
      try {
        await waitForClaimCount(claimsDir, 2);
        await unlink(cfgPath);
      } finally {
        await lease2.release();
      }
      await expect(pendingDelete).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
        message: 'Config is missing',
      });
    });
  });
});

describe('core/http', () => {
  test('jsonRequest handles network failure, invalid JSON, and non-OK responses', async () => {
    await expect(
      jsonRequest('https://example.test/fail', undefined, async () => {
        throw new TypeError('fetch failed');
      }),
    ).rejects.toMatchObject({ code: 'NETWORK_ERROR' });

    await expect(
      jsonRequest(
        'https://example.test/bad-get',
        undefined,
        async () => new Response('not-json', { status: 200 }),
      ),
    ).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
      details: { outcome: undefined },
      retryable: false,
    });

    await expect(
      jsonRequest(
        'https://example.test/bad-post',
        { a: 1 },
        async () => new Response('not-json', { status: 200 }),
      ),
    ).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
      details: { outcome: 'unknown' },
      retryable: false,
    });

    await expect(
      jsonRequest(
        'https://example.test/err-obj',
        undefined,
        async () =>
          new Response(JSON.stringify({ error: 'bad' }), { status: 400 }),
      ),
    ).rejects.toEqual({ status: 400, error: 'bad' });

    await expect(
      jsonRequest(
        'https://example.test/err-null',
        undefined,
        async () => new Response('null', { status: 500 }),
      ),
    ).rejects.toEqual({ status: 500, message: 'null' });

    await expect(
      jsonRequest(
        'https://example.test/err-str',
        undefined,
        async () => new Response(JSON.stringify('denied'), { status: 403 }),
      ),
    ).rejects.toEqual({ status: 403, message: 'denied' });

    expect(
      await jsonRequest(
        'https://example.test/ok',
        undefined,
        async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
      ),
    ).toEqual({ ok: true });
  });

  test('hlEndpoint and hlInfo construct mainnet/testnet requests', async () => {
    expect(hlEndpoint('mainnet')).toBe('https://api.hyperliquid.xyz');
    expect(hlEndpoint('testnet')).toBe('https://api.hyperliquid-testnet.xyz');

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ universe: [] }), { status: 200 }),
      );
    expect(await hlInfo('mainnet', 'meta')).toEqual({ universe: [] });
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://api.hyperliquid.xyz/info',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ type: 'meta' }),
      }),
    );
  });
});

describe('core/idempotency', () => {
  test('cloidForIntent, bindOrderCloid, responseOids, and entryOwnsOid cover all branches', () => {
    expect(newCloid()).toMatch(/^0x[0-9a-f]{32}$/);

    const entries: IntentCarrier[] = [
      { intentId: 'other', cloid: '0xother', stage: 'intent', data: null },
      { intentId: 'null-data', stage: 'intent', data: null },
      {
        intentId: 'nested',
        stage: 'intent',
        data: { input: { cloid: 123 } },
      },
      {
        intentId: 'nested',
        stage: 'intent',
        data: { input: { cloid: '0xfromdata' } },
      },
      { intentId: 'direct', cloid: '0xdirect', stage: 'intent', data: {} },
    ];

    expect(cloidForIntent(entries, 'direct')).toBe('0xdirect');
    expect(cloidForIntent(entries, 'nested')).toBe('0xfromdata');
    expect(cloidForIntent(entries, 'null-data')).toBeUndefined();
    expect(cloidForIntent(entries, 'missing')).toBeUndefined();

    const noIntent: Record<string, unknown> = {};
    const generated = bindOrderCloid(noIntent, entries);
    expect(generated).toMatch(/^0x[0-9a-f]{32}$/);
    expect(noIntent.cloid).toBe(generated);

    const presetCloid: Record<string, unknown> = { cloid: '0xpreset' };
    expect(bindOrderCloid(presetCloid, entries)).toBe('0xpreset');

    const reusePrior: Record<string, unknown> = { intentId: 'direct' };
    expect(bindOrderCloid(reusePrior, entries)).toBe('0xdirect');

    const matchingPrior: Record<string, unknown> = {
      intentId: 'direct',
      cloid: '0xdirect',
    };
    expect(bindOrderCloid(matchingPrior, entries)).toBe('0xdirect');

    expect(() =>
      bindOrderCloid({ intentId: 'direct', cloid: '0xconflict' }, entries),
    ).toThrow('intentId is already bound to a different cloid');

    expect(responseOids(null)).toEqual([]);
    expect(responseOids('primitive')).toEqual([]);
    expect(
      responseOids([
        null,
        'skip',
        { resting: { oid: 11 } },
        { filled: { oid: 22 } },
        { resting: { oid: 'bad' }, nested: { filled: { oid: 33 } } },
      ]),
    ).toEqual([11, 22, 33]);
    expect(entryOwnsOid({ resting: { oid: 11 } }, 11)).toBe(true);
    expect(entryOwnsOid({ resting: { oid: 11 } }, 99)).toBe(false);
  });
});

describe('core/journal', () => {
  test('journalTail covers ENOENT, empty, single newline, ENOTDIR, >4KB read growth, and >1MB limit', async () => {
    await withTempDir(async (dir) => {
      expect(await journalTail(join(dir, 'missing.jsonl'))).toEqual({
        size: 0,
        start: 0,
        tail: '',
        terminated: true,
      });

      const empty = join(dir, 'empty.jsonl');
      await writeFile(empty, '');
      expect(await journalTail(empty)).toEqual({
        size: 0,
        start: 0,
        tail: '',
        terminated: true,
      });

      // Single newline byte triggers `end === 0` (cond-expr arm 1).
      const singleNewline = join(dir, 'nl.jsonl');
      await writeFile(singleNewline, '\n');
      expect(await journalTail(singleNewline)).toEqual({
        size: 1,
        start: 0,
        tail: '',
        terminated: true,
      });

      // Non-ENOENT error (ENOTDIR) rethrows from journalTail.
      await expect(journalTail(join(empty, 'child'))).rejects.toThrow();

      // Record > 4096 bytes forces length growth loop (`length * 16`).
      const bigPath = join(dir, 'big.jsonl');
      const bigLine = JSON.stringify({ pad: 'a'.repeat(5000) });
      await writeFile(bigPath, '{"first":1}\n' + bigLine + '\n');
      const bigTail = await journalTail(bigPath);
      expect(bigTail.tail).toBe(bigLine);
      expect(bigTail.terminated).toBe(true);

      // Record > MAX_JOURNAL_RECORD_BYTES throws CONFIG_INVALID.
      const hugePath = join(dir, 'huge.jsonl');
      await writeFile(hugePath, 'x'.repeat(MAX_JOURNAL_RECORD_BYTES + 10));
      await expect(journalTail(hugePath)).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
        message: 'Journal record exceeds size limit',
      });
    });
  });

  test('repairTornTail repairs valid JSON missing newline and appendJournal enforces max size', async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, 'valid-torn.jsonl');
      await writeFile(path, '{"a":1}');
      const repaired = await repairTornTail(path, 123);
      expect(repaired).toEqual({
        repaired: true,
        tail: '{"a":1}',
        size: 8,
      });
      expect(await readFile(path, 'utf8')).toBe('{"a":1}\n');

      await expect(
        appendJournal(path, { big: 'x'.repeat(MAX_JOURNAL_RECORD_BYTES) }),
      ).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
        message: 'Journal record exceeds size limit',
      });
    });
  });

  test('appendOnce validates corrupt index, invalid reservation, mismatched result, and crash-recovery scans', async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, 'events.jsonl');
      const indexDir = `${path}.index`;
      await mkdir(indexDir, { recursive: true });
      const indexFor = (eventId: string) =>
        join(
          indexDir,
          `${createHash('sha256').update(eventId).digest('hex')}.json`,
        );

      // Corrupt JSON in index file rethrows non-ENOENT error.
      await writeFile(indexFor('evt-corrupt'), '{broken');
      await expect(
        appendOnce<{ eventId?: string; v: number }>(
          path,
          'evt-corrupt',
          async () => ({ v: 1 }),
        ),
      ).rejects.toThrow();

      // Negative offset throws Invalid journal reservation.
      await writeFile(indexFor('evt-neg'), JSON.stringify({ offset: -1 }));
      await expect(
        appendOnce<{ eventId?: string; v: number }>(
          path,
          'evt-neg',
          async () => ({ v: 1 }),
        ),
      ).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
        message: 'Invalid journal reservation',
      });

      // Seed journal with one record so stat(path).size > 0.
      await appendJournal(path, { eventId: 'seed', v: 0 });

      // Cached result with mismatched eventId throws.
      await writeFile(
        indexFor('evt-mismatch'),
        JSON.stringify({ offset: 0, result: { eventId: 'other' } }),
      );
      await expect(
        appendOnce<{ eventId?: string; v: number }>(
          path,
          'evt-mismatch',
          async () => ({ v: 1 }),
        ),
      ).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
        message: 'Journal index does not match its retained record',
      });

      // Cached result whose offset >= file size throws.
      await writeFile(
        indexFor('evt-short'),
        JSON.stringify({ offset: 99999, result: { eventId: 'evt-short' } }),
      );
      await expect(
        appendOnce<{ eventId?: string; v: number }>(
          path,
          'evt-short',
          async () => ({ v: 1 }),
        ),
      ).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
        message: 'Journal index does not match its retained record',
      });

      // Reservation without result when offset > file size throws truncated error.
      await writeFile(indexFor('evt-trunc'), JSON.stringify({ offset: 99999 }));
      await expect(
        appendOnce<{ eventId?: string; v: number }>(
          path,
          'evt-trunc',
          async () => ({ v: 1 }),
        ),
      ).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
        message: 'Journal was truncated after an append reservation',
      });

      // Crash-recovery scan finds matching record after non-matching records and persists index.
      await appendJournal(path, { eventId: 'evt-recovered', v: 42 });
      await writeFile(indexFor('evt-recovered'), JSON.stringify({ offset: 0 }));
      const makeRecovered = vi.fn<() => Promise<{ eventId?: string; v: number }>>(
        async () => ({ v: 999 }),
      );
      const recovered = await appendOnce(path, 'evt-recovered', makeRecovered);
      expect(recovered).toEqual({ eventId: 'evt-recovered', v: 42 });
      expect(makeRecovered).not.toHaveBeenCalled();

      // Crash-recovery scan finds nothing after offset -> invokes make() and appends.
      await writeFile(indexFor('evt-missing'), JSON.stringify({ offset: 0 }));
      const created = await appendOnce<{ eventId?: string; v: number }>(
        path,
        'evt-missing',
        async () => ({ v: 77 }),
      );
      expect(created).toEqual({ eventId: 'evt-missing', v: 77 });

      // Multi-chunk scan across > MAX_JOURNAL_RECORD_BYTES bytes with carry across chunk boundary.
      const chunkPath = join(dir, 'chunked.jsonl');
      const chunkIndexDir = `${chunkPath}.index`;
      await mkdir(chunkIndexDir, { recursive: true });
      const filler = JSON.stringify({ eventId: 'pad', d: 'x'.repeat(200_000) });
      // 6 filler lines (~1.2MB > MAX_JOURNAL_RECORD_BYTES + 1) followed by target record.
      const targetLine = JSON.stringify({ eventId: 'evt-chunked', ok: true });
      await writeFile(
        chunkPath,
        `${Array(6).fill(filler).join('\n')}\n${targetLine}\n`,
      );
      await writeFile(
        join(
          chunkIndexDir,
          `${createHash('sha256').update('evt-chunked').digest('hex')}.json`,
        ),
        JSON.stringify({ offset: 0 }),
      );
      const chunked = await appendOnce<{ eventId?: string; ok: boolean }>(
        chunkPath,
        'evt-chunked',
        async () => ({ ok: false }),
      );
      expect(chunked).toEqual({ eventId: 'evt-chunked', ok: true });
    });
  });
});

describe('core/lock (filesystem and unit cases)', () => {
  test('pidLiveness, parseLock, readLock, and holderState handle edge cases', async () => {
    expect(pidLiveness(0)).toBe('dead');
    expect(pidLiveness(-5)).toBe('dead');
    expect(pidLiveness(1.5)).toBe('dead');
    expect(pidLiveness(process.pid)).toBe('alive');

    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => {
      const err = new Error('operation not permitted') as NodeJS.ErrnoException;
      err.code = 'EPERM';
      throw err;
    });
    expect(pidLiveness(12345)).toBe('unknown');
    expect(
      holderState({ pid: 12345, createdAt: Date.now(), token: 't' }),
    ).toBe('unknown');
    killSpy.mockRestore();

    expect(
      parseLock(
        JSON.stringify({ pid: 123, createdAt: 1000, token: 'tok' }),
        999,
      ),
    ).toEqual({ pid: 123, createdAt: 1000, token: 'tok' });
    expect(parseLock(JSON.stringify({ pid: 123 }), 999)).toEqual({
      pid: 123,
      createdAt: 999,
      token: '',
    });
    expect(parseLock('null', 999)).toBeNull();
    expect(parseLock(JSON.stringify({ pid: 'bad' }), 999)).toBeNull();
    expect(parseLock(JSON.stringify({ pid: 0 }), 999)).toBeNull();
    expect(parseLock('42', 999)).toEqual({
      pid: 42,
      createdAt: 999,
      token: '',
    });
    expect(parseLock('not-a-lock', 999)).toBeNull();

    await withTempDir(async (dir) => {
      expect(await readLock(join(dir, 'absent.lock'))).toBeNull();

      // Valid JSON with pid + createdAt but no token hits token fallback in readLock.
      const noToken = join(dir, 'notoken.lock');
      await writeFile(noToken, JSON.stringify({ pid: 55, createdAt: 1234 }));
      expect(await readLock(noToken)).toEqual({
        pid: 55,
        createdAt: 1234,
        token: '',
      });

      // Valid JSON without createdAt falls back to stat + parseLock.
      const noCreatedAt = join(dir, 'nocreated.lock');
      await writeFile(noCreatedAt, JSON.stringify({ pid: 55 }));
      const parsedFallback = await readLock(noCreatedAt);
      expect(parsedFallback).toMatchObject({ pid: 55, token: '' });
      expect(typeof parsedFallback?.createdAt).toBe('number');

      // Legacy numeric PID falls back to stat + parseLock.
      const legacy = join(dir, 'legacy.lock');
      await writeFile(legacy, '77');
      expect(await readLock(legacy)).toMatchObject({ pid: 77, token: '' });
    });
  });

  test('acquireFileLock validates contenders, cleans dead claims, rejects exhausted tickets, and handles idempotent/replaced release', async () => {
    await withTempDir(async (dir) => {
      const corruptLock = join(dir, 'corrupt.lock');
      await mkdir(`${corruptLock}.claims`, { recursive: true });
      await writeFile(`${corruptLock}.claims/bad.json`, '{corrupt');
      await expect(acquireFileLock(corruptLock)).rejects.toMatchObject({
        code: 'INTERNAL',
        message: 'Unreadable lock contender',
      });

      const invalidLock = join(dir, 'invalid.lock');
      await mkdir(`${invalidLock}.claims`, { recursive: true });
      await writeFile(
        `${invalidLock}.claims/mismatch.json`,
        JSON.stringify({
          pid: process.pid,
          createdAt: Date.now(),
          token: 'wrong',
          ticket: 1,
        }),
      );
      await expect(acquireFileLock(invalidLock)).rejects.toMatchObject({
        code: 'INTERNAL',
        message: 'Invalid lock contender',
      });

      const exhaustedLock = join(dir, 'exhausted.lock');
      await mkdir(`${exhaustedLock}.claims`, { recursive: true });
      await writeFile(
        `${exhaustedLock}.claims/max.json`,
        JSON.stringify({
          pid: process.pid,
          createdAt: Date.now(),
          token: 'max',
          ticket: Number.MAX_SAFE_INTEGER,
        }),
      );
      await expect(acquireFileLock(exhaustedLock)).rejects.toMatchObject({
        code: 'INTERNAL',
        message: 'Lock ticket exhausted',
      });

      // Dead claim file is unlinked and lock succeeds.
      const deadClaimLock = join(dir, 'deadclaim.lock');
      await mkdir(`${deadClaimLock}.claims`, { recursive: true });
      await writeFile(
        `${deadClaimLock}.claims/dead.json`,
        JSON.stringify({
          pid: 1073741824,
          createdAt: 1,
          token: 'dead',
          ticket: 1,
        }),
      );
      const lease = await acquireFileLock(deadClaimLock);
      // Overwrite legacy lock with another token before releasing so release skips unlinking lockPath.
      await writeFile(
        deadClaimLock,
        JSON.stringify({ pid: process.pid, createdAt: Date.now(), token: 'other' }),
      );
      await lease.release();
      // Calling release a second time hits `if (released) return;`.
      await lease.release();

      // Re-entrant withFileLock on same path.
      const reentrantLock = join(dir, 'reentrant.lock');
      const value = await withFileLock(reentrantLock, async () =>
        withFileLock(reentrantLock, async () => 'ok'),
      );
      expect(value).toBe('ok');
    });
  });
});
