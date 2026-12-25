import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  appendFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli } from '../src/core/cli-main.js';
import {
  commandManifest,
  loadAllCommands,
  loadCommand,
} from '../src/commands/manifest.js';
import { commands, dispatch, setRouting } from '../src/core/router.js';
import { loadConfig, migrate, saveConfig, stateDir } from '../src/core/config.js';
import { paperDir } from '../src/core/mode.js';
import { audit, paperAudit } from '../src/core/audit.js';
import { executionScope } from '../src/core/operations.js';
import { events, paperEvents } from '../src/runner/events.js';
import { readLogs } from '../src/commands/logs.js';
import { paperSummary } from '../src/commands/paper.js';
import { PaperStore } from '../src/paper/store.js';
import type { PaperData } from '../src/paper/services.js';
import { installSkill } from '../src/commands/skill.js';
import {
  commandConfig,
  expiryStatus,
  paperRead,
  readCommand,
} from '../src/commands/read.js';
import {
  depositPath,
  writeDeposits,
  type Deposit,
} from '../src/funding/store.js';
import { accountFixture, quoteFixture } from './fixtures.js';

import '../src/commands/audit.js';
import '../src/commands/config.js';
import '../src/commands/deposit.js';
import '../src/commands/events.js';
import '../src/commands/logs.js';
import '../src/commands/market.js';
import '../src/commands/paper.js';
import '../src/commands/skill.js';
import '../src/commands/read.js';

const defaultFetch = globalThis.fetch;

const jsonResponse = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });

function stubMarketFetch(options?: {
  mids?: Record<string, string>;
  marks?: Record<string, string>;
  orders?: unknown[];
  agents?: { address: string; validUntil: number }[];
  maxBuilderFee?: number;
  failInfo?: boolean;
}) {
  const mids = options?.mids ?? { BTC: '20000' };
  const marks = options?.marks ?? { BTC: '20000' };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: unknown, init?: { body?: string }) => {
      if (options?.failInfo) {
        return jsonResponse({ error: 'upstream boom' }, 500);
      }
      const body = JSON.parse(init?.body ?? '{}') as { type?: string };
      if (body.type === 'meta') {
        return jsonResponse({
          universe: [
            { name: 'BTC', szDecimals: 5, maxLeverage: 40 },
            { name: 'NOMID', szDecimals: 2, maxLeverage: 10 },
          ],
        });
      }
      if (body.type === 'allMids') return jsonResponse(mids);
      if (body.type === 'metaAndAssetCtxs') {
        return jsonResponse([
          {
            universe: [
              { name: 'BTC', szDecimals: 5, maxLeverage: 40 },
              { name: 'NOMID', szDecimals: 2, maxLeverage: 10 },
            ],
          },
          [
            { markPx: marks.BTC ?? '20000', midPx: marks.BTC ?? '20000', funding: '0.0001' },
            { markPx: '10', midPx: '10', funding: '0' },
          ],
        ]);
      }
      if (body.type === 'frontendOpenOrders') {
        return jsonResponse(
          options?.orders ?? [
            {
              coin: 'BTC',
              oid: 42,
              cloid: '0x' + '1'.repeat(32),
              sz: '0.1',
              limitPx: '19000',
              side: 'B',
            },
          ],
        );
      }
      if (body.type === 'clearinghouseState') {
        return jsonResponse(accountFixture);
      }
      if (body.type === 'extraAgents') {
        return jsonResponse(options?.agents ?? []);
      }
      if (body.type === 'maxBuilderFee') {
        return jsonResponse(options?.maxBuilderFee ?? 25);
      }
      if (body.type === 'userNonFundingLedgerUpdates') {
        return jsonResponse([]);
      }
      return jsonResponse({ ok: true });
    }),
  );
}

function captureSignalStop() {
  let stopFn: (() => void) | undefined;
  const origOnce = process.once.bind(process);
  const spy = vi.spyOn(process, 'once').mockImplementation(((
    event: string | symbol,
    listener: (...args: unknown[]) => void,
  ) => {
    if (event === 'SIGINT') stopFn = listener as () => void;
    return origOnce(event, listener);
  }) as typeof process.once);
  return {
    stop: () => stopFn?.(),
    restore: () => spy.mockRestore(),
  };
}

function fakeStdin(chunks: string[], isTTY = false) {
  return {
    isTTY,
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk;
    },
  };
}

afterEach(() => {
  setRouting(undefined);
  vi.restoreAllMocks();
  vi.stubGlobal('fetch', defaultFetch);
});

describe('manifest.ts', () => {
  test('loadCommand handles known, unknown, and undefined names; loadAllCommands loads all modules', async () => {
    expect(commandManifest.length).toBeGreaterThan(0);
    await loadCommand('config');
    await loadCommand('nonexistent-command');
    await loadCommand(undefined);
    await loadAllCommands();
    expect(commands.has('market')).toBe(true);
    expect(commands.has('paper')).toBe(true);
    expect(commands.has('skill')).toBe(true);
  });
});

describe('cli-main.ts', () => {
  test('fastHelp resolves mode via --paper, --live, configPath, BLOXWAP_MODE, default homedir, and catch', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bloxwap-climain-'));
    const origMode = process.env.BLOXWAP_MODE;
    delete process.env.BLOXWAP_MODE;
    try {
      const run = async (argv: string[], stdin = fakeStdin([], true)) => {
        let out = '';
        let exitCode = -1;
        await runCli({
          argv,
          stdin,
          write: (chunk) => {
            out += chunk;
          },
          setExitCode: (code) => {
            exitCode = code;
          },
        });
        return { out, body: out ? JSON.parse(out) : null, exitCode };
      };

      // --paper + --pretty + -h
      const rPaper = await run(['-h', '--paper', '--pretty']);
      expect(rPaper.exitCode).toBe(0);
      expect(rPaper.body).toMatchObject({ ok: true, mode: 'paper', paper: true });
      expect(rPaper.out).toContain('\n  ');

      // --live + --help (compact)
      const rLive = await run(['--help', '--live']);
      expect(rLive.exitCode).toBe(0);
      expect(rLive.body).toMatchObject({ ok: true, mode: 'live', paper: false });

      // explicit --config with paper mode
      const paperCfg = join(dir, 'paper-config.json');
      await writeFile(paperCfg, JSON.stringify({ mode: 'paper' }));
      const rCfgPaper = await run(['--config', paperCfg]);
      expect(rCfgPaper.body).toMatchObject({ ok: true, mode: 'paper', paper: true });

      // explicit --config with live mode
      const liveCfg = join(dir, 'live-config.json');
      await writeFile(liveCfg, JSON.stringify({ mode: 'live' }));
      const rCfgLive = await run(['help', '--config', liveCfg]);
      expect(rCfgLive.body).toMatchObject({ ok: true, mode: 'live', paper: false });

      // explicit --config with JSON null (hits raw?.mode nullish branch)
      const nullCfg = join(dir, 'null-config.json');
      await writeFile(nullCfg, 'null');
      const rCfgNull = await run(['help', '--config', nullCfg]);
      expect(rCfgNull.body).toMatchObject({ ok: true, mode: 'live', paper: false });

      // explicit --config missing file (hits catch -> live)
      const rCfgMissing = await run(['help', '--config', join(dir, 'missing.json')]);
      expect(rCfgMissing.body).toMatchObject({ ok: true, mode: 'live', paper: false });

      // BLOXWAP_MODE env override
      process.env.BLOXWAP_MODE = 'paper';
      const rEnvPaper = await run([]);
      expect(rEnvPaper.body).toMatchObject({ ok: true, mode: 'paper', paper: true });
      process.env.BLOXWAP_MODE = 'live';
      const rEnvLive = await run(['--config', paperCfg]);
      expect(rEnvLive.body).toMatchObject({ ok: true, mode: 'live', paper: false });

      // BLOXWAP_MODE unset (falls back to homedir)
      delete process.env.BLOXWAP_MODE;
      const rHomeDir = await run([]);
      expect(rHomeDir.body).toMatchObject({ ok: true });
    } finally {
      if (origMode === undefined) delete process.env.BLOXWAP_MODE;
      else process.env.BLOXWAP_MODE = origMode;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('inspectArgs flags, non-fastHelp dispatch, schema, routed commands, streaming, stdin limit and catch', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bloxwap-climain-full-'));
    const cfgPath = join(dir, 'config.json');
    await saveConfig(migrate({}), cfgPath);
    try {
      const run = async (argv: string[], stdin = fakeStdin([], true)) => {
        let out = '';
        let exitCode = -1;
        await runCli({
          argv,
          stdin,
          write: (chunk) => {
            out += chunk;
          },
          setExitCode: (code) => {
            exitCode = code;
          },
        });
        return { out, body: out ? JSON.parse(out) : null, exitCode };
      };

      // --config without trailing path sets fastHelp = false -> dispatches and errors
      const rMissingCfg = await run(['help', '--config']);
      expect(rMissingCfg.exitCode).not.toBe(0);
      expect(rMissingCfg.body).toMatchObject({ ok: false, code: 'CONFIG_INVALID' });

      // --network disables fastHelp -> loads all commands for help
      const rNetHelp = await run(['help', '--network', 'testnet']);
      expect(rNetHelp.exitCode).toBe(0);
      expect(rNetHelp.body).toMatchObject({ ok: true });

      // --json disables fastHelp
      const rJsonHelp = await run(['help', '--json', '{}']);
      expect(rJsonHelp.exitCode).toBe(0);

      // --no-* flag disables fastHelp
      const rNoFlag = await run(['config', 'validate', '--config', cfgPath, '--no-yes', '--pretty']);
      expect(rNoFlag.exitCode).toBe(0);
      expect(rNoFlag.out).toContain('\n  ');

      // generic --flag=val, --flag val, --flag --other, trailing --flag
      const rSchemaAll = await run(['schema', '--all']);
      expect(rSchemaAll.exitCode).toBe(0);
      expect(rSchemaAll.body).toMatchObject({ ok: true });

      const rSchemaOne = await run(['schema', 'config']);
      expect(rSchemaOne.exitCode).toBe(0);
      expect(rSchemaOne.body).toMatchObject({ ok: true });

      // inspectArgs generic --flag with =, value, followed by another flag, and at end
      const rGenericFlags = await run([
        'config',
        'get',
        'mode',
        '--config',
        cfgPath,
        '--yes=false',
        '--extra',
        'val',
        '--flagA',
        '--flagB',
      ]);
      expect(rGenericFlags.body).toMatchObject({ ok: false });

      // non-empty stdin bypasses fastHelp even for 'help'
      const rStdinHelp = await run(['help'], fakeStdin(['{}'], false));
      expect(rStdinHelp.exitCode).toBe(0);
      expect(rStdinHelp.body).toMatchObject({ ok: true });

      // empty non-TTY stdin still allows fastHelp
      const rEmptyStdin = await run(['help'], fakeStdin([], false));
      expect(rEmptyStdin.exitCode).toBe(0);

      // routed command (routedCommandNames.has('orders') === true) in paper mode
      const rRouted = await run(['orders', '--paper', '--config', cfgPath]);
      expect(rRouted.exitCode).toBe(0);
      expect(rRouted.body).toMatchObject({ ok: true, mode: 'paper' });

      // streaming command ok -> runCli skips write (result.context.streaming && result.body.ok)
      await rm(join(paperDir(), 'logs'), { recursive: true, force: true });
      const rStreamOk = await run(['logs', '--paper', '--config', cfgPath]);
      expect(rStreamOk.exitCode).toBe(0);
      expect(rStreamOk.out).toBe('');

      // streaming command error -> runCli writes error body (!result.body.ok)
      await mkdir(paperDir(), { recursive: true });
      await writeFile(join(paperDir(), 'logs'), 'not-a-dir');
      try {
        const rStreamErr = await run(['logs', '--paper', '--config', cfgPath]);
        expect(rStreamErr.exitCode).not.toBe(0);
        expect(rStreamErr.body).toMatchObject({ ok: false });
      } finally {
        await rm(join(paperDir(), 'logs'), { force: true });
      }

      // stdin > 1 MiB throws AgentCliError -> caught in runCli catch block
      const huge = 'a'.repeat(1_048_577);
      const rHuge = await run(['config'], fakeStdin([huge], false));
      expect(rHuge.exitCode).not.toBe(0);
      expect(rHuge.body).toMatchObject({
        ok: false,
        code: 'CONFIG_INVALID',
        message: 'JSON input exceeds 1 MiB',
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('commands/audit.ts', () => {
  test('filters by scope, allScopes, since, intent/intentId, cloid, limit, and 512KB byte cap', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bloxwap-audit-cmd-'));
    const cfgPath = join(dir, 'config.json');
    const master = '0x' + 'a'.repeat(40);
    await saveConfig(migrate({ network: 'testnet', masterAddress: master }), cfgPath);
    const liveScope = await executionScope(await loadConfig(cfgPath));
    await rm(audit.path, { force: true });
    await rm(paperAudit.path, { force: true });
    try {
      await audit.append('intent', { n: 1 }, { intentId: 'i1', cloid: 'c1', scope: liveScope });
      await audit.append('intent', { n: 2 }, { intentId: 'i2', cloid: 'c2', scope: 'testnet:other' });
      await audit.append('intent', { n: 3 }, { intentId: 'i1', cloid: 'c3', scope: liveScope });
      await audit.append('intent', { n: 4 }, { intentId: 'i4', cloid: 'c1', scope: liveScope });

      // Default scoped (skips 'testnet:other')
      const scoped = await dispatch(['audit', '--config', cfgPath]);
      expect(scoped.body).toMatchObject({ ok: true });
      expect((scoped.body as { data: { seq: number }[] }).data.map((e) => e.seq)).toEqual([
        1, 3, 4,
      ]);

      // --all-scopes + --since + --limit
      const allLimited = await dispatch([
        'audit',
        '--config',
        cfgPath,
        '--all-scopes',
        '--since',
        '1',
        '--limit',
        '1',
      ]);
      expect((allLimited.body as { data: { seq: number }[] }).data.map((e) => e.seq)).toEqual([2]);

      // --intent alias + --cloid filter
      const byIntent = await dispatch([
        'audit',
        '--config',
        cfgPath,
        '--intent',
        'i1',
        '--cloid',
        'c3',
      ]);
      expect((byIntent.body as { data: { seq: number }[] }).data.map((e) => e.seq)).toEqual([3]);

      // --intent-id takes precedence over --intent
      const byIntentId = await dispatch([
        'audit',
        '--config',
        cfgPath,
        '--intent-id',
        'i4',
        '--intent',
        'i1',
      ]);
      expect((byIntentId.body as { data: { seq: number }[] }).data.map((e) => e.seq)).toEqual([4]);

      // 512KB response cap stops after first entry when second pushes bytes >= 512_000
      const big = 'x '.repeat(150_000);
      await paperAudit.append('intent', { blob: big }, { intentId: 'big1', scope: 'paper:s' });
      await paperAudit.append('intent', { blob: big }, { intentId: 'big2', scope: 'paper:s' });
      const capped = await dispatch(['audit', '--paper', '--all-scopes', '--config', cfgPath]);
      expect((capped.body as { data: unknown[] }).data).toHaveLength(1);
    } finally {
      await rm(audit.path, { force: true });
      await rm(paperAudit.path, { force: true });
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('commands/config.ts', () => {
  test('covers validate, get, set validations, approval/master/network/mode guards and invalid keys', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bloxwap-cfg-cmd-'));
    const cfgPath = join(dir, 'config.json');
    const addr1 = '0x' + 'a'.repeat(40);
    const addr2 = '0x' + 'b'.repeat(40);
    const agent = '0x' + 'c'.repeat(40);
    await saveConfig(migrate({ network: 'testnet' }), cfgPath);
    try {
      // validate
      expect((await dispatch(['config', 'validate', '--config', cfgPath])).body).toMatchObject({
        ok: true,
        data: { valid: true, version: 1 },
      });

      // default action ('get') without key -> returns full config
      expect((await dispatch(['config', '--config', cfgPath])).body).toMatchObject({
        ok: true,
        data: { network: 'testnet' },
      });

      // get existing nested key & missing nested key (hits ?. and ?? null)
      expect((await dispatch(['config', 'get', 'builder.fee', '--config', cfgPath])).body).toMatchObject({
        ok: true,
        data: 0,
      });
      expect((await dispatch(['config', 'get', 'missing.deep.key', '--config', cfgPath])).body).toMatchObject({
        ok: true,
        data: null,
      });

      // bad action, missing key, missing value
      for (const argv of [
        ['config', 'unknown', '--config', cfgPath],
        ['config', 'set', '--config', cfgPath],
        ['config', 'set', 'network', '--config', cfgPath],
      ]) {
        expect((await dispatch(argv)).body).toMatchObject({
          ok: false,
          code: 'CONFIG_INVALID',
        });
      }

      // protected approval fields
      expect(
        (await dispatch(['config', 'set', 'approved', 'true', '--config', cfgPath])).body,
      ).toMatchObject({
        ok: false,
        code: 'CONFIG_INVALID',
        message: 'Approval state is managed by init, rotate and revoke',
      });

      // set masterAddress before agentAddress exists -> allowed
      expect(
        (await dispatch(['config', 'set', 'masterAddress', addr1, '--config', cfgPath])).body,
      ).toMatchObject({ ok: true });

      // set mode to live when already live (without --yes) -> allowed
      expect(
        (await dispatch(['config', 'set', 'mode', 'live', '--config', cfgPath])).body,
      ).toMatchObject({ ok: true });

      // set network when approvedNetwork is unset -> allowed
      expect(
        (await dispatch(['config', 'set', 'network', 'mainnet', '--config', cfgPath])).body,
      ).toMatchObject({ ok: true });

      // nested traversal errors: missing own prop, falsy value (builder.fee === 0), primitive value (network)
      for (const badKey of ['nonexistent.sub', 'builder.fee.sub', 'network.sub']) {
        expect(
          (await dispatch(['config', 'set', badKey, '1', '--config', cfgPath])).body,
        ).toMatchObject({
          ok: false,
          code: 'CONFIG_INVALID',
          message: 'Unknown config key',
        });
      }

      // prototype pollution key
      expect(
        (await dispatch(['config', 'set', 'builder.__proto__', '1', '--config', cfgPath])).body,
      ).toMatchObject({
        ok: false,
        code: 'CONFIG_INVALID',
        message: 'Invalid key',
      });

      // Save config with agentAddress & approvedNetwork to test masterAddress and network guards
      const approvedCfgPath = join(dir, 'approved-config.json');
      await saveConfig(
        migrate({
          network: 'testnet',
          approvedNetwork: 'testnet',
          masterAddress: addr1,
          agentAddress: agent,
        }),
        approvedCfgPath,
      );

      // same masterAddress (different case) -> allowed
      expect(
        (
          await dispatch([
            'config',
            'set',
            'masterAddress',
            '0x' + 'A'.repeat(40),
            '--config',
            approvedCfgPath,
          ])
        ).body,
      ).toMatchObject({ ok: true });

      // different masterAddress -> rejected
      expect(
        (
          await dispatch([
            'config',
            'set',
            'masterAddress',
            addr2,
            '--config',
            approvedCfgPath,
          ])
        ).body,
      ).toMatchObject({
        ok: false,
        code: 'CONFIG_INVALID',
        message: 'Use a separate config for a different master account',
      });

      // same network as approvedNetwork -> allowed
      expect(
        (
          await dispatch([
            'config',
            'set',
            'network',
            'testnet',
            '--config',
            approvedCfgPath,
          ])
        ).body,
      ).toMatchObject({ ok: true });

      // different network from approvedNetwork -> rejected
      expect(
        (
          await dispatch([
            'config',
            'set',
            'network',
            'mainnet',
            '--config',
            approvedCfgPath,
          ])
        ).body,
      ).toMatchObject({
        ok: false,
        code: 'CONFIG_INVALID',
        message:
          'Network is pinned to the agent approval; use a separate config for another network',
      });

      // agentAddress present with undefined masterAddress -> hits config.masterAddress?.toLowerCase()
      const agentOnlyCfgPath = join(dir, 'agent-only-config.json');
      await saveConfig(
        migrate({ network: 'testnet', agentAddress: agent }),
        agentOnlyCfgPath,
      );
      expect(
        (
          await dispatch([
            'config',
            'set',
            'masterAddress',
            addr1,
            '--config',
            agentOnlyCfgPath,
          ])
        ).body,
      ).toMatchObject({
        ok: false,
        code: 'CONFIG_INVALID',
        message: 'Use a separate config for a different master account',
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('commands/deposit.ts', () => {
  test('covers paper rejection, missing masterAddress, resume steps, signature submission, and abandon', async () => {
    const { generatePrivateKey, privateKeyToAccount } = await import(
      'viem/accounts'
    );
    const dir = await mkdtemp(join(tmpdir(), 'bloxwap-deposit-cmd-'));
    const cfgPath = join(dir, 'config.json');
    const masterWallet = privateKeyToAccount(generatePrivateKey());
    const master = masterWallet.address;
    const signPayload = {
      signatureKind: 'eip712',
      domain: { name: 'Relay', version: '1', chainId: 42161 },
      types: { Authorize: [{ name: 'nonce', type: 'uint256' }] },
      primaryType: 'Authorize',
      message: { nonce: '1' },
    };
    const validSignature = await masterWallet.signTypedData({
      domain: signPayload.domain,
      types: signPayload.types,
      primaryType: 'Authorize',
      message: { nonce: 1n },
    });
    const quote: Deposit['quote'] = structuredClone(quoteFixture);
    quote.details.recipient = master;
    quote.steps = [
      {
        id: 'auth',
        kind: 'signature',
        requestId: 'dep-1',
        depositAddress: master,
        items: [
          {
            status: 'incomplete',
            data: {
              sign: signPayload,
              post: { method: 'POST', endpoint: '/authorize', body: { ok: true } },
            },
          },
        ],
      },
    ];
    const makeDeposit = (id: string): Deposit => ({
      id,
      network: 'testnet',
      recipient: master,
      route: 'route',
      quote,
      expiresAt: Date.now() + 60_000,
      state: 'awaiting_funds',
      baseline: '0',
      createdAt: Date.now(),
      completedSteps: [],
    });

    try {
      // Paper mode rejected
      await saveConfig(migrate({ network: 'testnet', masterAddress: master }), cfgPath);
      expect(
        (await dispatch(['deposit', '--paper', '--deposit-id', 'dep-1', '--config', cfgPath])).body,
      ).toMatchObject({ ok: false, code: 'CONFIG_INVALID' });

      // Missing masterAddress (hits config.masterAddress ?? '') -> unknown deposit error
      const noMasterCfg = join(dir, 'no-master.json');
      await saveConfig(migrate({ network: 'testnet' }), noMasterCfg);
      await writeDeposits([makeDeposit('dep-1'), makeDeposit('dep-2')]);
      expect(
        (await dispatch(['deposit', '--deposit-id', 'dep-1', '--config', noMasterCfg])).body,
      ).toMatchObject({ ok: false, code: 'CONFIG_INVALID' });

      // Resume deposit steps (no signature, and signature without stepId)
      const resumed = await dispatch([
        'deposit',
        '--deposit-id',
        'dep-1',
        '--config',
        cfgPath,
      ]);
      expect(resumed.body).toMatchObject({
        ok: true,
        data: { depositId: 'dep-1', steps: [expect.objectContaining({ id: 'auth:0' })] },
      });

      const sigWithoutStep = await dispatch([
        'deposit',
        '--deposit-id',
        'dep-1',
        '--signature',
        validSignature,
        '--config',
        cfgPath,
      ]);
      expect(sigWithoutStep.body).toMatchObject({
        ok: true,
        data: { depositId: 'dep-1' },
      });

      // Submit signature with both signature and stepId
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => jsonResponse({ ok: true })),
      );
      const submitted = await dispatch([
        'deposit',
        '--deposit-id',
        'dep-1',
        '--step-id',
        'auth:0',
        '--signature',
        validSignature,
        '--config',
        cfgPath,
      ]);
      expect(submitted.body).toMatchObject({
        ok: true,
        data: { depositId: 'dep-1' },
      });

      // Abandon deposit
      const abandoned = await dispatch([
        'deposit',
        '--deposit-id',
        'dep-2',
        '--abandon',
        '--config',
        cfgPath,
      ]);
      expect(abandoned.body).toMatchObject({
        ok: true,
        data: { depositId: 'dep-2', state: 'abandoned' },
      });
    } finally {
      await rm(depositPath(), { force: true });
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('commands/events.ts', () => {
  test('replays live/paper events and follows live, paper allScopes, and paper scoped with fingerprint cache and missing state', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bloxwap-events-cmd-'));
    const cfgPath = join(dir, 'config.json');
    const master = '0x' + 'd'.repeat(40);
    await saveConfig(migrate({ network: 'testnet', masterAddress: master }), cfgPath);
    const liveScope = await executionScope(await loadConfig(cfgPath));
    await rm(events.path, { force: true });
    await rm(paperEvents.path, { force: true });
    try {
      // Live replay (scoped)
      await events.append('runner_state', { ready: true, scope: liveScope });
      const liveReplay = await dispatch(['events', '--config', cfgPath]);
      expect(liveReplay.body).toMatchObject({
        ok: true,
        data: [expect.objectContaining({ type: 'runner_state', scope: liveScope })],
      });

      // Live follow: captures stdout event and stops cleanly on signal
      {
        const written: string[] = [];
        const sig = captureSignalStop();
        const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((
          chunk: string | Uint8Array,
        ) => {
          written.push(String(chunk));
          sig.stop();
          return true;
        }) as typeof process.stdout.write);
        try {
          const res = await dispatch(['events', '--follow', '--config', cfgPath]);
          expect(res.body).toMatchObject({ ok: true, data: null });
          expect(written.length).toBeGreaterThan(0);
        } finally {
          writeSpy.mockRestore();
          sig.restore();
        }
      }

      // Paper follow with --all-scopes (hits paper && !input.allScopes false branch)
      {
        const sig = captureSignalStop();
        const origSetTimeout = globalThis.setTimeout;
        const timeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
          fn: (...args: unknown[]) => void,
          ms?: number,
          ...args: unknown[]
        ) => {
          if (ms === 250) queueMicrotask(() => sig.stop());
          return origSetTimeout(fn, ms, ...args);
        }) as typeof globalThis.setTimeout);
        try {
          const res = await dispatch([
            'events',
            '--paper',
            '--follow',
            '--all-scopes',
            '--config',
            cfgPath,
          ]);
          expect(res.body).toMatchObject({ ok: true, data: null });
        } finally {
          timeoutSpy.mockRestore();
          sig.restore();
        }
      }

      // Paper follow scoped: hits initial fingerprint miss, cached fingerprint hit, and missing state.json catch
      {
        const paperCfg = await commandConfig({
          configPath: cfgPath,
          paper: true,
          pretty: false,
        });
        const pScope = await executionScope(paperCfg);
        await paperEvents.append('runner_state', { ready: true, scope: pScope });
        const paperStatePath = join(paperDir(), 'state.json');

        const written: string[] = [];
        const sig = captureSignalStop();
        const origSetTimeout = globalThis.setTimeout;
        let pollSleeps = 0;
        const timeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
          fn: (...args: unknown[]) => void,
          ms?: number,
          ...args: unknown[]
        ) => {
          if (ms === 250) {
            pollSleeps++;
            if (pollSleeps === 1) {
              // Iteration 1 finished (fingerprint miss + event written); trigger iteration 2 quickly
              return origSetTimeout(fn, 0, ...args);
            }
            if (pollSleeps === 2) {
              // Iteration 2 finished (cached fingerprint hit); remove state.json before iteration 3
              rmSync(paperStatePath, { force: true });
              return origSetTimeout(fn, 0, ...args);
            }
            // Iteration 3 finished (missing state.json catch ran); abort cleanly during sleep
            queueMicrotask(() => sig.stop());
            return origSetTimeout(fn, 1000, ...args);
          }
          return origSetTimeout(fn, ms, ...args);
        }) as typeof globalThis.setTimeout);
        const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((
          chunk: string | Uint8Array,
        ) => {
          written.push(String(chunk));
          return true;
        }) as typeof process.stdout.write);
        try {
          const res = await dispatch(['events', '--paper', '--follow', '--config', cfgPath]);
          expect(res.body).toMatchObject({ ok: true, data: null });
          expect(written.length).toBeGreaterThan(0);
          expect(pollSleeps).toBeGreaterThanOrEqual(3);
        } finally {
          writeSpy.mockRestore();
          timeoutSpy.mockRestore();
          sig.restore();
        }
      }
    } finally {
      await rm(events.path, { force: true });
      await rm(paperEvents.path, { force: true });
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('commands/logs.ts', () => {
  test('readLogs handles default options, ENOENT, non-ENOENT, blank lines, non-log files, filters and sorting', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bloxwap-logs-read-'));
    try {
      // Default options with missing default logs directory -> ENOENT -> []
      await rm(join(stateDir(), 'logs'), { recursive: true, force: true });
      expect(await readLogs()).toEqual([]);

      // Non-ENOENT error (passing a file path as directory -> ENOTDIR)
      const notDir = join(dir, 'file');
      await writeFile(notDir, 'x');
      await expect(readLogs({ directory: notDir })).rejects.toThrow();

      // Blank lines, non-matching filename, compareTime (<, >, =), level/since/requestId mismatches
      await writeFile(join(dir, 'ignore.txt'), 'not json\n');
      await writeFile(
        join(dir, 'runner.jsonl'),
        [
          '',
          JSON.stringify({ level: 'debug', time: '2026-01-03T00:00:00.000Z', requestId: 'r1' }),
          JSON.stringify({ level: 'warn', time: '2026-01-03T00:00:00.000Z', requestId: 'r1' }),
          JSON.stringify({ level: 'warn', time: '2026-01-01T00:00:00.000Z', requestId: 'r1' }),
          JSON.stringify({ level: 'error', time: '2026-01-02T00:00:00.000Z', requestId: 'r2' }),
          JSON.stringify({ level: 'warn', time: '2026-01-02T00:00:00.000Z', requestId: 'r1' }),
          JSON.stringify({ level: 'warn', time: '2026-01-02T00:00:00.000Z', requestId: 'r1' }),
        ].join('\n') + '\n',
      );

      const all = await readLogs({ directory: dir });
      expect(all).toHaveLength(6);
      expect(all[0]).toMatchObject({ time: '2026-01-01T00:00:00.000Z' });
      expect(all[5]).toMatchObject({ time: '2026-01-03T00:00:00.000Z' });

      const filtered = await readLogs({
        directory: dir,
        level: 'warn',
        since: '2026-01-02T00:00:00.000Z',
        requestId: 'r1',
      });
      expect(filtered).toHaveLength(3);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('logs dispatch covers non-follow (live & paper) and follow (ENOENT, ENOTDIR, append, truncate, rotate, sort, abort)', async () => {
    const liveLogs = join(stateDir(), 'logs');
    const paperLogs = join(paperDir(), 'logs');
    await rm(liveLogs, { recursive: true, force: true });
    await rm(paperLogs, { recursive: true, force: true });
    try {
      // Non-follow paper with logs
      await mkdir(paperLogs, { recursive: true });
      await writeFile(
        join(paperLogs, 'runner.jsonl'),
        JSON.stringify({ level: 'info', time: '2026-01-01T00:00:00.000Z', token: 'secret' }) + '\n',
      );
      const outNonFollow: string[] = [];
      const spy1 = vi.spyOn(process.stdout, 'write').mockImplementation(((c: string | Uint8Array) => {
        outNonFollow.push(String(c));
        return true;
      }) as typeof process.stdout.write);
      try {
        const res = await dispatch(['logs', '--paper']);
        expect(res.body).toMatchObject({ ok: true, data: { lines: 1 } });
        expect(outNonFollow[0]).toContain('[REDACTED]');
      } finally {
        spy1.mockRestore();
      }

      // Follow with missing directory (ENOENT in readdir) + abort during sleep
      await rm(paperLogs, { recursive: true, force: true });
      {
        const sig = captureSignalStop();
        const origSetTimeout = globalThis.setTimeout;
        const timeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
          fn: (...args: unknown[]) => void,
          ms?: number,
          ...args: unknown[]
        ) => {
          if (ms === 250) queueMicrotask(() => sig.stop());
          return origSetTimeout(fn, ms, ...args);
        }) as typeof globalThis.setTimeout);
        try {
          const res = await dispatch(['logs', '--paper', '--follow']);
          expect(res.body).toMatchObject({ ok: true, data: { lines: 0 } });
        } finally {
          timeoutSpy.mockRestore();
          sig.restore();
        }
      }

      // Follow with non-ENOENT error (file instead of directory -> ENOTDIR throws)
      await mkdir(paperDir(), { recursive: true });
      await writeFile(paperLogs, 'not-a-dir');
      {
        const res = await dispatch(['logs', '--paper', '--follow']);
        expect(res.body).toMatchObject({ ok: false });
      }
      await rm(paperLogs, { force: true });

      // Follow live: initial batch (>1 sorted), truncation, rotation/deletion, single-item append, synchronous stop
      await mkdir(liveLogs, { recursive: true });
      const mainLog = join(liveLogs, 'runner.jsonl');
      const oldLog = join(liveLogs, 'runner-1.jsonl');
      await writeFile(join(liveLogs, 'other.txt'), 'ignored\n');
      await writeFile(
        mainLog,
        [
          '',
          JSON.stringify({ level: 'debug', time: '2026-01-02T00:00:00.000Z' }),
          JSON.stringify({ level: 'warn', time: '2026-01-02T00:00:02.000Z' }),
          JSON.stringify({ level: 'warn', time: '2026-01-02T00:00:01.000Z' }),
        ].join('\n') + '\n',
      );
      await writeFile(
        oldLog,
        JSON.stringify({ level: 'warn', time: '2026-01-02T00:00:01.000Z' }) + '\n',
      );

      const streamed: string[] = [];
      const sig = captureSignalStop();
      const origSetTimeout = globalThis.setTimeout;
      let pollSleeps = 0;
      const timeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
        fn: (...args: unknown[]) => void,
        ms?: number,
        ...args: unknown[]
      ) => {
        if (ms === 250) {
          pollSleeps++;
          if (pollSleeps === 1) {
            // Iteration 1 finished: truncate mainLog (info.size < entry.offset) & delete oldLog (cursors.delete)
            writeFileSync(mainLog, '');
            rmSync(oldLog, { force: true });
            return origSetTimeout(fn, 10, ...args);
          }
          if (pollSleeps === 2) {
            // Iteration 2 finished (saw truncation + removed deleted inode): append a single matching line
            appendFileSync(
              mainLog,
              JSON.stringify({ level: 'error', time: '2026-01-02T00:00:03.000Z' }) + '\n',
            );
            return origSetTimeout(fn, 10, ...args);
          }
        }
        return origSetTimeout(fn, ms, ...args);
      }) as typeof globalThis.setTimeout);
      const spy2 = vi.spyOn(process.stdout, 'write').mockImplementation(((
        chunk: string | Uint8Array,
      ) => {
        const text = String(chunk);
        streamed.push(text);
        if (text.includes('2026-01-02T00:00:03.000Z')) {
          // Stop synchronously during write so `if (!abort.signal.aborted)` takes the false branch
          sig.stop();
        }
        return true;
      }) as typeof process.stdout.write);
      try {
        const res = await dispatch(['logs', '--follow', '--level', 'info']);
        expect(res.body).toMatchObject({ ok: true, data: { lines: 4 } });
        expect(streamed).toHaveLength(4);
        expect(pollSleeps).toBe(2);
      } finally {
        spy2.mockRestore();
        timeoutSpy.mockRestore();
        sig.restore();
      }
    } finally {
      await rm(liveLogs, { recursive: true, force: true });
      await rm(paperLogs, { recursive: true, force: true });
    }
  });
});

describe('commands/market.ts', () => {
  test('discovers live and paper markets, rejects missing mid, and maps upstream errors', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bloxwap-market-cmd-'));
    const cfgPath = join(dir, 'config.json');
    await saveConfig(migrate({ network: 'testnet' }), cfgPath);
    try {
      stubMarketFetch({ mids: { BTC: '20500' } });

      // Live mode
      const live = await dispatch(['market', '--coin', 'BTC', '--config', cfgPath]);
      expect(live.body).toMatchObject({
        ok: true,
        mode: 'live',
        data: {
          coin: 'BTC',
          asset: '0',
          szDecimals: '5',
          maxLeverage: '40',
          mid: '20500',
        },
      });

      // Paper mode switches network to mainnet
      const paper = await dispatch(['market', '--coin', 'BTC', '--paper', '--config', cfgPath]);
      expect(paper.body).toMatchObject({
        ok: true,
        mode: 'paper',
        data: { coin: 'BTC', mid: '20500' },
      });

      // Market present in meta but missing in allMids -> UNKNOWN_MARKET
      const noMid = await dispatch(['market', '--coin', 'NOMID', '--config', cfgPath]);
      expect(noMid.body).toMatchObject({
        ok: false,
        code: 'UNKNOWN_MARKET',
        message: 'Market has no mid price',
      });

      // Unknown coin -> caught and mapped
      const unknown = await dispatch(['market', '--coin', 'DOESNOTEXIST', '--config', cfgPath]);
      expect(unknown.body).toMatchObject({ ok: false, code: 'UNKNOWN_MARKET' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('commands/paper.ts', () => {
  test('covers paperSummary rollover/positions, dispatch actions, balance override and direct context.paper branches', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bloxwap-paper-cmd-'));
    const cfgPath = join(dir, 'config.json');
    await saveConfig(migrate({}), cfgPath);
    try {
      const storeDir = join(dir, 'paper');
      const store = new PaperStore(storeDir, 10_000);
      await store.update((state) => {
        state.dayStartAt = 0; // force rolloverDay branch
        state.positions.push({
          coin: 'BTC',
          size: '0.5',
          entryPx: '20000',
          leverage: { type: 'cross', value: 10 },
        });
      });

      const customData: PaperData = {
        book: async () => ({ bids: [], asks: [] }),
        marks: async () => ({ BTC: '21000' }),
        fundingRates: async () => ({ BTC: '0' }),
        mids: async () => ({ BTC: '21000' }),
        coinOfAsset: async () => 'BTC',
        maxLeverageOf: async () => 40,
      };

      // Day rollover + position mapping
      const rolled = await paperSummary(store, customData);
      expect(rolled.positions).toEqual([
        expect.objectContaining({
          coin: 'BTC',
          size: '0.5',
          entryPrice: '20000',
          markPrice: '21000',
          leverage: '10',
          marginMode: 'cross',
        }),
      ]);

      // Second call hits non-rollover branch (loaded.dayStartAt >= midnight)
      const sameDay = await paperSummary(store, customData);
      expect(sameDay.positions).toHaveLength(1);

      // Dispatch default summary (uses default paperData())
      stubMarketFetch({ marks: { BTC: '20000' } });
      await dispatch(['paper', 'reset', '--yes', '--balance', '5000', '--config', cfgPath]);
      const summary = await dispatch(['paper', '--config', cfgPath]);
      expect(summary.body).toMatchObject({
        ok: true,
        mode: 'paper',
        data: { startingBalance: '5000' },
      });

      // Unknown action throws CONFIG_INVALID
      const badAction = await dispatch(['paper', 'bogus', '--config', cfgPath]);
      expect(badAction.body).toMatchObject({
        ok: false,
        code: 'CONFIG_INVALID',
        message: 'Use paper summary or paper reset',
      });

      // Direct execute with context.paper === undefined and context.paper === false
      const paperCmd = commands.get('paper')!;
      const resUndef = await paperCmd.execute(
        { args: ['reset'], yes: true },
        { configPath: cfgPath, pretty: false },
      );
      expect(resUndef).toMatchObject({ reset: true });
      const resFalse = await paperCmd.execute(
        { args: ['reset'], yes: true, balance: 2500 },
        { configPath: cfgPath, pretty: false, paper: false },
      );
      expect(resFalse).toMatchObject({ reset: true, startingBalance: '2500' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('commands/skill.ts', () => {
  test('covers default options, CODEX_HOME, default ~/.codex, non-ENOENT read error, and CLI dispatch', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bloxwap-skill-cmd-'));
    const origCodexHome = process.env.CODEX_HOME;
    try {
      // CODEX_HOME set -> installs under CODEX_HOME
      process.env.CODEX_HOME = join(dir, 'env-codex');
      const fromEnv = await installSkill('codex');
      expect(fromEnv.path).toBe(
        join(dir, 'env-codex', 'skills', 'agent-cli', 'SKILL.md'),
      );
      expect(fromEnv.changed).toBe(true);

      // CODEX_HOME unset -> falls back to join(home, '.codex')
      delete process.env.CODEX_HOME;
      const fromHome = await installSkill('codex', { home: dir });
      expect(fromHome.path).toBe(join(dir, '.codex', 'skills', 'agent-cli', 'SKILL.md'));

      // Non-ENOENT error on readFile (SKILL.md is a directory -> EISDIR)
      const dirHome = join(dir, 'eisdir-home');
      await mkdir(join(dirHome, '.claude', 'skills', 'agent-cli', 'SKILL.md'), {
        recursive: true,
      });
      await expect(installSkill('claude', { home: dirHome })).rejects.toThrow();

      // Dispatch valid install & invalid subcommand
      const ok = await dispatch(['skill', 'install', '--target', 'claude', '--force']);
      expect(ok.body).toMatchObject({ ok: true, data: { target: 'claude' } });
      expect(await readFile((ok.body as { data: { path: string } }).data.path, 'utf8')).toContain(
        'agent-cli',
      );

      const bad = await dispatch(['skill', 'remove']);
      expect(bad.body).toMatchObject({
        ok: false,
        code: 'CONFIG_INVALID',
        message: 'Use skill install --target claude|codex',
      });
    } finally {
      if (origCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = origCodexHome;
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('commands/read.ts', () => {
  test('covers expiryStatus, paperRead, live readCommand, commandConfig, error mapping and pagination', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bloxwap-read-cmd-'));
    const cfgPath = join(dir, 'config.json');
    const master = '0x' + 'a'.repeat(40);
    const agent = '0x' + 'b'.repeat(40);
    try {
      // expiryStatus without agentExpiry and with default now
      expect(expiryStatus(migrate({}))).toEqual({
        expiry: null,
        daysRemaining: null,
        warnings: [],
      });
      expect(expiryStatus(migrate({ agentExpiry: Date.now() + 86_400_000 }))).toMatchObject({
        warnings: expect.any(Array),
      });

      // paperRead default startingBalance + orders
      const pStore = new PaperStore();
      await pStore.reset(10_000);
      await pStore.update((state) => {
        state.positions.push({
          coin: 'BTC',
          size: '0.1',
          entryPx: '20000',
          leverage: { type: 'cross', value: 5 },
        });
      });
      stubMarketFetch({ marks: { BTC: '20000' } });
      expect(await paperRead('orders')).toEqual([]);
      expect(await paperRead('balance')).toMatchObject({ accountValue: '10000' });
      expect(await paperRead('positions')).toHaveLength(1);
      expect(await paperRead('status')).toMatchObject({ mode: 'paper' });

      // commandConfig with network override and paper undefined/true/false
      await saveConfig(migrate({ network: 'testnet', masterAddress: master }), cfgPath);
      const c1 = await commandConfig({ configPath: cfgPath, pretty: false, network: 'mainnet' });
      expect(c1.network).toBe('mainnet');
      const c2 = await commandConfig({ configPath: cfgPath, pretty: false, paper: true });
      expect(c2.mode).toBe('paper');
      const c3 = await commandConfig({ configPath: cfgPath, pretty: false, paper: false });
      expect(c3.mode).toBe('live');

      // live readCommand without masterAddress -> AGENT_NOT_APPROVED
      await expect(readCommand('balance', migrate({ mode: 'live' }))).rejects.toMatchObject({
        code: 'AGENT_NOT_APPROVED',
      });

      // Write a settled deposit so status maps deposits without hitting Relay
      const settledDeposit: Deposit = {
        id: 'settled-1',
        network: 'testnet',
        recipient: master,
        route: 'route',
        quote: quoteFixture,
        expiresAt: 2_000_000_000_000,
        state: 'settled',
        baseline: '0',
        createdAt: 1,
        completedSteps: [],
      };
      await writeDeposits([settledDeposit]);

      // live orders, balance, positions, status (with builder.fee > 0, builder.fee === 0, empty builder.address, agentAddress defined & undefined)
      stubMarketFetch({
        agents: [{ address: agent, validUntil: Date.now() + 86_400_000 }],
        maxBuilderFee: 30,
      });

      const liveCfg = migrate({
        network: 'testnet',
        masterAddress: master,
        agentAddress: agent,
        builder: { address: '0x' + 'c'.repeat(40), fee: 10 },
      });

      const liveOrders = (await readCommand('orders', liveCfg)) as Record<string, unknown>[];
      expect(liveOrders[0]).toMatchObject({ coin: 'BTC', oid: '42' });

      expect(await readCommand('balance', liveCfg)).toMatchObject({ withdrawable: '96' });
      expect(await readCommand('positions', liveCfg)).toHaveLength(1);

      const statusWithFee = (await readCommand('status', liveCfg)) as {
        approvedMaxBuilderFee: string;
        agent: { approved: boolean };
        deposits: { id: string; state: string }[];
      };
      expect(statusWithFee.approvedMaxBuilderFee).toBe('30');
      expect(statusWithFee.agent.approved).toBe(true);
      expect(statusWithFee.deposits).toEqual([{ id: 'settled-1', state: 'settled' }]);

      // status with builder.fee === 0 and undefined agentAddress (hits ?. nullish branch)
      const statusNoFee = (await readCommand(
        'status',
        migrate({ network: 'testnet', masterAddress: master }),
      )) as { approvedMaxBuilderFee: string; agent: { approved: boolean } };
      expect(statusNoFee.approvedMaxBuilderFee).toBe('0');
      expect(statusNoFee.agent.approved).toBe(false);

      // status with builder.fee > 0 but empty builder.address (hits second operand of && false branch)
      const statusEmptyBuilder = (await readCommand('status', {
        ...liveCfg,
        builder: { fee: 10, address: '' },
      })) as { approvedMaxBuilderFee: string };
      expect(statusEmptyBuilder.approvedMaxBuilderFee).toBe('0');

      // live readCommand error mapped via mapHyperliquidError
      stubMarketFetch({ failInfo: true });
      await expect(readCommand('balance', liveCfg)).rejects.toMatchObject({
        code: 'UPSTREAM_ERROR',
      });

      // dispatch pagination on array result (orders/positions) vs object result (balance)
      stubMarketFetch({
        orders: [
          { coin: 'BTC', oid: 1, sz: '0.1', limitPx: '100', side: 'B' },
          { coin: 'ETH', oid: 2, sz: '0.2', limitPx: '200', side: 'A' },
        ],
      });
      const sliced = await dispatch([
        'orders',
        '--config',
        cfgPath,
        '--offset',
        '1',
        '--limit',
        '1',
      ]);
      expect(sliced.body).toMatchObject({
        ok: true,
        data: [expect.objectContaining({ coin: 'ETH', oid: '2' })],
      });
    } finally {
      await rm(depositPath(), { force: true });
      await rm(dir, { recursive: true, force: true });
    }
  });
});
