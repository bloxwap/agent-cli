import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  appendFile,
  link,
  mkdir,
  readFile,
  rm,
  truncate,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { createConnection, createServer, Socket, type Server } from 'node:net';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import {
  EventStore,
  events,
  followEvents,
  readEvents,
  type RunnerEvent,
} from '../src/runner/events.js';
import { health, runnerHealth, startHeartbeat } from '../src/runner/health.js';
import {
  Runner,
  activeRunner,
  runnerPidPath,
  runningInfo,
  setActiveRunner,
} from '../src/runner/lifecycle.js';
import {
  MAX_RPC_BYTES,
  commandRequestMac,
  pingResponseMac,
  routeToRunner,
  rpcAuth,
  rpcCall,
  rpcServer,
  socketPath,
} from '../src/runner/rpc.js';
import { Subscriptions } from '../src/runner/subscriptions.js';
import {
  loadConfig,
  migrate,
  saveConfig,
  stateDir,
} from '../src/core/config.js';
import { withFileLock } from '../src/core/lock.js';
import { commands } from '../src/core/router.js';
import { AgentCliError } from '../src/errors/index.js';
import {
  makeSocketTempDir,
  restoreUnmockedFetch,
  waitForLockContender,
} from './test-helpers.js';

const tempDirs: string[] = [];
async function makeDir(_prefix?: string) {
  const dir = await makeSocketTempDir();
  tempDirs.push(dir);
  return dir;
}

const dummySigner = {
  address: ('0x' + 'a'.repeat(40)) as `0x${string}`,
  signTypedData: async () => '0x1234' as `0x${string}`,
};

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  restoreUnmockedFetch();
  if (activeRunner) {
    try {
      await activeRunner.shutdown();
    } catch {
      /* ignore cleanup errors in tests intentionally injecting them */
    }
    setActiveRunner(undefined);
  }
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('runner/events coverage', () => {
  test('readEvents handles empty file, blank lines, limit cap, and 512KB byte cap', async () => {
    const dir = await makeDir('bloxwap-ev-');
    const path = join(dir, 'events.jsonl');

    // Empty file hits start >= size
    await writeFile(path, '');
    expect(await readEvents(path)).toEqual([]);

    // Append events and inject blank lines
    const store = new EventStore(path);
    await store.append('error', { n: 1 });
    await store.append('error', { n: 2 });
    await appendFile(path, '\n\n');
    const all = await readEvents(path);
    expect(all.map((e) => e.seq)).toEqual([1, 2]);

    // Explicit limit hits result.length >= limit
    expect(await readEvents(path, 0, [], 1)).toHaveLength(1);

    // 512KB byte cap when limit is finite and > 1
    const bigPath = join(dir, 'big.jsonl');
    const bigStore = new EventStore(bigPath);
    const pad = 'q '.repeat(150_000);
    await bigStore.append('error', { pad });
    await bigStore.append('error', { pad });
    const capped = await readEvents(bigPath, 0, [], 10);
    expect(capped).toHaveLength(1);
  });

  test('EventStore handles primitive payloads, negative fees, non-quarantined tail repair, and failed appends', async () => {
    const dir = await makeDir('bloxwap-ev-store-');
    const path = join(dir, 'events.jsonl');
    const store = new EventStore(path);

    // Non-object payload for non-fill and fill (hits obj fallback + normalizeFillAmounts early return)
    const e1 = await store.append('error', 'raw-string');
    expect(e1.data).toBe('raw-string');
    const e2 = await store.append('fill', 'not-an-object');
    expect(e2.data).toBe('not-an-object');

    // Negative fee (maker rebate) in normalizeFillAmounts
    const e3 = await store.append('fill', { tid: 42, fee: '-0.05' });
    expect(e3.data).toMatchObject({ tid: 42, feeUnits: '-5000000' });

    // Valid JSON tail missing trailing newline -> repairTornTail returns quarantine: undefined
    const unterminated = JSON.stringify({
      seq: 4,
      timestamp: new Date().toISOString(),
      type: 'error',
      data: { ok: true },
      mode: 'live',
      paper: false,
    });
    await appendFile(path, unterminated);
    await store.append('deposit', { id: 'after-repair' });
    const all = await readEvents(path);
    const repairedEvent = all.find((e) => e.type === 'journal_repaired');
    expect(repairedEvent?.data).toEqual({ quarantine: null });

    // Rejected append exercises detached .catch(() => {}) and pending cleanup
    await expect(
      store.append('fill', { tid: 99, fee: 'not-a-number' }),
    ).rejects.toThrow();
    await store.flush();
  });

  test('followEvents covers defaults, ENOENT, non-ENOENT, unchanged, incremental, byte-cap continuation, scope change, truncation, rotation, repair, and abort paths', async () => {
    const dir = await makeDir('bloxwap-ev-follow-');

    // Non-ENOENT stat error rethrows
    const regularFile = join(dir, 'not-a-dir');
    await writeFile(regularFile, 'x');
    await expect(
      followEvents({
        path: join(regularFile, 'events.jsonl'),
        write: () => {},
        interval: 5,
      }),
    ).rejects.toThrow();

    // Default options (no path, no types, no since, no interval) + abort during sleep
    {
      const defaultAbort = new AbortController();
      const origSetTimeout = globalThis.setTimeout;
      const timeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
        fn: (...args: unknown[]) => void,
        ms?: number,
        ...args: unknown[]
      ) => {
        if (ms === 250) queueMicrotask(() => defaultAbort.abort());
        return origSetTimeout(fn, ms, ...args);
      }) as typeof globalThis.setTimeout);
      try {
        await followEvents({
          signal: defaultAbort.signal,
          write: () => {},
        });
      } finally {
        timeoutSpy.mockRestore();
      }
    }

    // Abort inside write callback hits `if (options.signal?.aborted) break;`
    const abortInWritePath = join(dir, 'abort-write.jsonl');
    await new EventStore(abortInWritePath).append('error', { step: 1 });
    const acWrite = new AbortController();
    const seenWrite: RunnerEvent[] = [];
    await followEvents({
      path: abortInWritePath,
      types: ['error'],
      since: 0,
      scope: undefined,
      interval: 5,
      signal: acWrite.signal,
      write: (ev) => {
        seenWrite.push(ev);
        acWrite.abort();
      },
    });
    expect(seenWrite).toHaveLength(1);

    // Multi-poll transitions: ENOENT -> create (with 2x 300KB events so offset < info.size on poll 2)
    // -> unchanged -> append -> scope change -> torn tail -> truncate -> rotate
    const path = join(dir, 'follow.jsonl');
    const store = new EventStore(path);
    const ac = new AbortController();
    const received: RunnerEvent[] = [];
    let currentScope = 'scope-a';
    let polls = 0;
    const pollWaiters: (() => void)[] = [];

    const follower = followEvents({
      path,
      interval: 1,
      signal: ac.signal,
      scope: async () => {
        polls++;
        while (pollWaiters.length) pollWaiters.shift()!();
        return currentScope;
      },
      write: (ev) => received.push(ev),
    });

    const waitPolls = async (delta: number) => {
      const target = polls + delta;
      while (polls < target) {
        await new Promise<void>((r) => pollWaiters.push(r));
      }
    };

    // Poll 1+: file does not exist yet (ENOENT -> info is null)
    await waitPolls(2);

    // Create file with two 300KB events in scope-a:
    // First read hits 512KB cap leaving offset < size; next poll hits offset >= info.size === false!
    const pad = 'z'.repeat(300_000);
    await store.append('error', { tag: 'big1', pad }, { scope: 'scope-a' });
    await store.append('error', { tag: 'big2', pad }, { scope: 'scope-a' });
    await waitPolls(4);
    expect(received.length).toBe(2);

    // Unchanged poll (sameFile && info.size === lastSize && offset >= info.size && scope === lastScope)
    await waitPolls(2);

    // Incremental append on same file & scope -> startOffset = offset > 0
    await store.append('error', { tag: 'inc' }, { scope: 'scope-a' });
    await waitPolls(2);
    expect(received.length).toBe(3);

    // Append an event for scope-b, then switch dynamic scope callback -> scope !== lastScope resets startOffset to 0
    await store.append('error', { tag: 'b1' }, { scope: 'scope-b' });
    await waitPolls(2);
    currentScope = 'scope-b';
    await waitPolls(2);
    expect(received.length).toBe(4);

    // Append torn tail on same file -> startOffset > 0 && repaired.repaired === true resets start to 0
    await appendFile(path, '{"broken');
    await waitPolls(2);

    // Truncate file on same inode -> info.size < offset resets startOffset to 0
    await truncate(path, 0);
    await waitPolls(2);

    // Rotate file (unlink + new file with different inode) -> sameFile === false
    await unlink(path);
    await new EventStore(path).append(
      'error',
      { tag: 'rotated' },
      { scope: 'scope-b' },
    );
    await waitPolls(2);

    ac.abort();
    await follower;
    expect(received.length).toBeGreaterThanOrEqual(4);
  });

  test('readEventsFrom resets start to 0 when file shrinks between stat and lock acquisition', async () => {
    const dir = await makeDir('bloxwap-ev-shrink-');
    const path = join(dir, 'shrink.jsonl');
    const store = new EventStore(path);
    await store.append('error', { n: 1 });
    await store.append('error', { n: 2 });

    const ac = new AbortController();
    const received: RunnerEvent[] = [];
    let polls = 0;
    const pollWaiters: (() => void)[] = [];
    let gotTwo!: () => void;
    const receivedTwo = new Promise<void>((r) => (gotTwo = r));
    let pauseNextScope = false;
    let enteredPausedScope: (() => void) | undefined;
    let releasePausedScope: (() => void) | undefined;
    const waitPoll = async (target: number) => {
      while (polls < target) {
        await new Promise<void>((r) => pollWaiters.push(r));
      }
    };
    const follower = followEvents({
      path,
      interval: 1,
      signal: ac.signal,
      scope: async () => {
        polls++;
        while (pollWaiters.length) pollWaiters.shift()!();
        if (pauseNextScope) {
          pauseNextScope = false;
          const gate = new Promise<void>((r) => (releasePausedScope = r));
          enteredPausedScope?.();
          await gate;
        }
        return undefined as unknown as string;
      },
      write: (ev) => {
        received.push(ev);
        if (received.length >= 2) gotTwo();
      },
    });

    await receivedTwo;

    // Pause followEvents right before stat(path), append while holding the lock,
    // then release it so stat(path) sees the larger size and blocks on withFileLock
    // before we truncate the file to 0.
    const paused = new Promise<void>((r) => (enteredPausedScope = r));
    pauseNextScope = true;
    await paused;
    const pollsBeforeRelease = polls;
    await withFileLock(path + '.lock', async () => {
      await appendFile(
        path,
        JSON.stringify({
          seq: 3,
          timestamp: new Date().toISOString(),
          type: 'error',
          data: { n: 3 },
          mode: 'live',
          paper: false,
        }) + '\n',
      );
      const followerWaiting = waitForLockContender(path + '.lock');
      releasePausedScope!();
      // Wait deterministically for followEvents to finish stat(path) and block on withFileLock.
      await followerWaiting;
      await truncate(path, 0);
    });

    await waitPoll(pollsBeforeRelease + 1);
    ac.abort();
    await follower;
  });
});

describe('runner/health coverage', () => {
  test('health covers disconnected subscriptions and paper simulated signer', () => {
    const paperRunner = new Runner(migrate({ mode: 'paper' }));
    expect(health(paperRunner, paperRunner.info.startedAt + 1000)).toMatchObject(
      {
        wsState: 'disconnected',
        wsStale: true,
        lastFillTime: null,
        signingSession: 'simulated',
      },
    );
  });

  test('runnerHealth covers live and paper pid files when activeRunner is unset', async () => {
    setActiveRunner(undefined);
    const livePidPath = runnerPidPath('live');
    const paperPidPath = runnerPidPath('paper');
    await mkdir(join(stateDir(), 'paper'), { recursive: true, mode: 0o700 });
    const record = {
      pid: process.pid,
      startedAt: Date.now(),
      network: 'testnet',
      ready: false,
      token: 'health-token',
    };
    await writeFile(livePidPath, JSON.stringify(record));
    await writeFile(paperPidPath, JSON.stringify(record));
    try {
      expect(await runnerHealth('live')).toMatchObject({
        pid: String(process.pid),
        wsState: 'unknown',
        signingSession: 'unknown',
      });
      expect(await runnerHealth('paper')).toMatchObject({
        pid: String(process.pid),
        wsState: 'unknown',
        signingSession: 'simulated',
      });
    } finally {
      await unlink(livePidPath).catch(() => {});
      await unlink(paperPidPath).catch(() => {});
    }
  });

  test('startHeartbeat covers missing masterAddress and error handling in tick catch', async () => {
    const dir = await makeDir('bloxwap-health-');
    const subs = {
      state: 'connected',
      lastMessage: Date.now(),
      lastFill: null,
    } as unknown as Subscriptions;

    // Without masterAddress -> skips pollDeposits
    const noMaster = new Runner(migrate({}), dir);
    startHeartbeat(noMaster, subs);
    await noMaster.shutdown();

    // With masterAddress & corrupt deposits.json -> enters .catch and logs error event
    const depositsPath = join(stateDir(), 'deposits.json');
    await mkdir(stateDir(), { recursive: true });
    await writeFile(depositsPath, '{corrupt');
    try {
      const withMaster = new Runner(
        migrate({ masterAddress: '0x' + 'c'.repeat(40) }),
        dir,
      );
      const appendSpy = vi.spyOn(events, 'append');
      startHeartbeat(withMaster, subs);
      await withMaster.shutdown();
      expect(appendSpy).toHaveBeenCalledWith(
        'error',
        expect.objectContaining({ ok: false }),
        expect.any(Object),
      );
    } finally {
      await unlink(depositsPath).catch(() => {});
    }
  });
});

describe('runner/lifecycle coverage', () => {
  test('runnerPidPath(paper) targets paper state directory', () => {
    expect(runnerPidPath('paper')).toContain('paper');
  });

  test('runningInfo handles corrupt pid, dead-on-second-check, unknown holder, activeRunner, startup timeout, and ping token mismatch', async () => {
    const dir = await makeDir('bloxwap-life-info-');
    const pidPath = join(dir, 'runner.pid');

    // Invalid JSON -> CONFIG_INVALID
    await writeFile(pidPath, '{broken');
    await expect(runningInfo(pidPath)).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
    });

    const validRecord = {
      pid: process.pid,
      startedAt: Date.now(),
      network: 'testnet' as const,
      ready: false,
      token: 'tok-1',
    };
    await writeFile(pidPath, JSON.stringify(validRecord));

    // holder === 'dead' on second holderState check (process dies between L53 and L82)
    let killCalls = 0;
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => {
      killCalls++;
      if (killCalls === 1) return true;
      const err = new Error('ESRCH') as NodeJS.ErrnoException;
      err.code = 'ESRCH';
      throw err;
    });
    expect(await runningInfo(pidPath)).toBeNull();
    killSpy.mockRestore();

    // holder === 'unknown' (EPERM from process.kill) -> unresponsive
    const permSpy = vi.spyOn(process, 'kill').mockImplementation(() => {
      const err = new Error('EPERM') as NodeJS.ErrnoException;
      err.code = 'EPERM';
      throw err;
    });
    expect(await runningInfo(pidPath)).toMatchObject({
      ready: false,
      status: 'unresponsive',
    });
    permSpy.mockRestore();

    // activeRunner matching pid & token vs mismatched pid / token
    const runner = new Runner(migrate({}), dir);
    setActiveRunner(runner);
    // Different token with same pid
    expect(await runningInfo(pidPath)).toMatchObject({
      ready: false,
      status: 'starting',
    });
    // Different pid on activeRunner
    const savedPid = runner.info.pid;
    runner.info.pid = process.pid + 1;
    expect(await runningInfo(pidPath)).toMatchObject({
      ready: false,
      status: 'starting',
    });
    runner.info.pid = savedPid;
    // Matching pid & token
    await writeFile(
      pidPath,
      JSON.stringify({ ...validRecord, token: runner.info.token }),
    );
    expect(await runningInfo(pidPath)).toMatchObject({
      token: runner.info.token,
      ready: false,
    });
    setActiveRunner(undefined);

    // Startup timeout (> STARTUP_TIMEOUT_MS) -> unresponsive
    // Keep startedAt >= this process's real start time so Linux /proc/<pid>/stat
    // PID-reuse detection does not treat process.pid as a recycled PID.
    const realDateNow = Date.now.bind(Date);
    await writeFile(
      pidPath,
      JSON.stringify({
        ...validRecord,
        ready: false,
        startedAt: realDateNow(),
      }),
    );
    const nowSpy = vi
      .spyOn(Date, 'now')
      .mockImplementation(() => realDateNow() + 60_000);
    try {
      expect(await runningInfo(pidPath)).toMatchObject({
        ready: false,
        status: 'unresponsive',
      });
    } finally {
      nowSpy.mockRestore();
    }

    // Ready runner with mismatched ping token -> unresponsive
    const pingRunner = new Runner(migrate({}), dir);
    await rpcServer(pingRunner, { pretty: false });
    try {
      await writeFile(
        pidPath,
        JSON.stringify({
          ...validRecord,
          ready: true,
          token: 'different-token',
        }),
      );
      expect(await runningInfo(pidPath)).toMatchObject({
        ready: false,
        status: 'unresponsive',
      });
    } finally {
      await pingRunner.shutdown();
    }
  });

  test('Runner.start checks config/network/mode/account mismatch, timer callback, and startup failure cleanup', async () => {
    const dir = await makeDir('bloxwap-life-start-');
    const first = new Runner(
      migrate({
        network: 'testnet',
        mode: 'live',
        masterAddress: '0x' + '1'.repeat(40),
      }),
      dir,
    );
    await first.start(async () => dummySigner);
    try {
      // Different network
      const diffNet = new Runner(
        migrate({
          network: 'mainnet',
          mode: 'live',
          masterAddress: '0x' + '1'.repeat(40),
        }),
        dir,
      );
      await expect(diffNet.start(async () => dummySigner)).rejects.toMatchObject(
        { code: 'CONFIG_INVALID' },
      );

      // Different mode
      const diffMode = new Runner(
        migrate({
          network: 'testnet',
          mode: 'paper',
          masterAddress: '0x' + '1'.repeat(40),
        }),
        dir,
      );
      await expect(
        diffMode.start(async () => dummySigner),
      ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });

      // Different account (including undefined masterAddress)
      const diffAcct = new Runner(
        migrate({
          network: 'testnet',
          mode: 'live',
          masterAddress: '0x' + '2'.repeat(40),
        }),
        dir,
      );
      await expect(
        diffAcct.start(async () => dummySigner),
      ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });

      const noAcct = new Runner(
        migrate({ network: 'testnet', mode: 'live' }),
        dir,
      );
      await expect(noAcct.start(async () => dummySigner)).rejects.toMatchObject(
        { code: 'CONFIG_INVALID' },
      );

      // Different configPath
      const altConfigPath = join(dir, 'other-config.json');
      await saveConfig(
        migrate({
          network: 'testnet',
          mode: 'live',
          masterAddress: '0x' + '1'.repeat(40),
        }),
        altConfigPath,
      );
      const loadedAlt = await loadConfig(altConfigPath);
      const diffCfg = new Runner(loadedAlt, dir);
      await expect(diffCfg.start(async () => dummySigner)).rejects.toMatchObject(
        { code: 'CONFIG_INVALID' },
      );
    } finally {
      await first.shutdown();
    }

    // Startup failure before timer is created (loadSigner rejects)
    const dirFail1 = await makeDir('bloxwap-life-fail1-');
    const fail1 = new Runner(migrate({}), dirFail1);
    await expect(
      fail1.start(async () => {
        throw new Error('signer failed');
      }),
    ).rejects.toThrow('signer failed');

    // Startup failure after timer is created (logger.flush rejects) -> clears timer
    const dirFail2 = await makeDir('bloxwap-life-fail2-');
    const fail2 = new Runner(migrate({}), dirFail2);
    vi.spyOn(fail2.logger, 'flush').mockRejectedValueOnce(
      new Error('flush boom'),
    );
    await expect(fail2.start(async () => dummySigner)).rejects.toThrow(
      'flush boom',
    );

    // Heartbeat keep-alive interval callback runs under fake timers
    const dirTimer = await makeDir('bloxwap-life-timer-');
    const timerRunner = new Runner(migrate({}), dirTimer);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    await timerRunner.start(async () => dummySigner);
    vi.advanceTimersByTime(30_000);
    await timerRunner.shutdown();
    vi.useRealTimers();
  });

  test('Runner releaseOwnership, shutdown AggregateError, and signals error handler', async () => {
    // Token mismatch in runner.pid leaves file intact
    const dirMismatch = await makeDir('bloxwap-life-tok-');
    const r1 = new Runner(migrate({}), dirMismatch);
    await r1.start(async () => dummySigner);
    await writeFile(
      join(dirMismatch, 'runner.pid'),
      JSON.stringify({ token: 'some-other-token' }),
    );
    await r1.shutdown();
    expect(
      JSON.parse(await readFile(join(dirMismatch, 'runner.pid'), 'utf8')),
    ).toEqual({ token: 'some-other-token' });

    // SyntaxError in runner.pid is swallowed by releaseOwnership
    const dirSyntax = await makeDir('bloxwap-life-syn-');
    const r2 = new Runner(migrate({}), dirSyntax);
    await r2.start(async () => dummySigner);
    await writeFile(join(dirSyntax, 'runner.pid'), '{not-json');
    await r2.shutdown();

    // Non-ENOENT, non-SyntaxError (EISDIR) is rethrown by releaseOwnership
    const dirEisdir = await makeDir('bloxwap-life-eisdir-');
    const r3 = new Runner(migrate({}), dirEisdir);
    await r3.start(async () => dummySigner);
    await unlink(join(dirEisdir, 'runner.pid'));
    await mkdir(join(dirEisdir, 'runner.pid'));
    await expect(r3.shutdown()).rejects.toThrow();

    // Shutdown collects cleanup errors + logger flush error into AggregateError
    const dirAgg = await makeDir('bloxwap-life-agg-');
    const r4 = new Runner(migrate({}), dirAgg);
    r4.onShutdown(async () => {
      throw new Error('cleanup error');
    });
    vi.spyOn(r4.logger, 'flush').mockRejectedValueOnce(new Error('flush error'));
    await expect(r4.shutdown()).rejects.toBeInstanceOf(AggregateError);

    // signals() invokes shutdown and logs failure to stderr + sets exitCode = 1
    const dirSig = await makeDir('bloxwap-life-sig-');
    const r5 = new Runner(migrate({}), dirSig);
    r5.onShutdown(async () => {
      throw new Error('sig cleanup fail');
    });
    r5.signals();
    let stderrLogged!: () => void;
    const logged = new Promise<void>((r) => (stderrLogged = r));
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk) => {
        if (String(chunk).includes('Runner cleanup failed')) stderrLogged();
        return true;
      });
    const prevExitCode = process.exitCode;
    try {
      process.emit('SIGINT');
      await logged;
      expect(stderrSpy).toHaveBeenCalledWith(
        expect.stringContaining('Runner cleanup failed'),
      );
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = prevExitCode;
      stderrSpy.mockRestore();
    }
  });
});

describe('runner/rpc coverage', () => {
  test('socketPath returns secret-bound Windows named pipe when process.platform is win32', () => {
    const desc = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', {
      value: 'win32',
      configurable: true,
    });
    try {
      expect(() => socketPath('/tmp/demo')).toThrow(
        /Windows runner IPC requires a per-session secret/,
      );
      const secretA = 'a'.repeat(64);
      const secretB = 'b'.repeat(64);
      expect(socketPath('/tmp/demo', secretA)).toMatch(
        /^\\\\\.\\pipe\\bloxwap-[0-9a-f]{32}$/,
      );
      expect(socketPath('/tmp/demo', secretA)).not.toBe(
        socketPath('/tmp/demo', secretB),
      );
    } finally {
      if (desc) Object.defineProperty(process, 'platform', desc);
    }
  });

  test('rpcServer rejects non-socket stale file and unlinks stale real socket', async () => {
    const dirNonSock = await makeDir('bloxwap-rpc-nonsock-');
    await writeFile(socketPath(dirNonSock), 'not a socket');
    const r1 = new Runner(migrate({}), dirNonSock);
    await expect(rpcServer(r1, { pretty: false })).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
    });

    // Create a genuine stale Unix domain socket via hard-link
    const dirStale = await makeDir('bloxwap-rpc-stale-');
    const tmpSock = join(dirStale, 'tmp.sock');
    const staleSock = socketPath(dirStale);
    const srv = createServer();
    await new Promise<void>((res) => srv.listen(tmpSock, res));
    await link(tmpSock, staleSock);
    await new Promise<void>((res) => srv.close(() => res()));

    const r2 = new Runner(migrate({}), dirStale);
    await rpcServer(r2, { pretty: false }, async () => ({ ok: true }));
    try {
      expect(
        await rpcCall('status', {}, staleSock, 15_000, rpcAuth(r2)),
      ).toEqual({ ok: true });
    } finally {
      await r2.shutdown();
    }
  });

  test('rpcServer handles invalid JSON/schema, paper mode, caller mode mismatch, config.get, unavailable method, invalid input, fingerprint error, buffer cap, stopping, and runner.shutdown', async () => {
    const dir = await makeDir('bloxwap-rpc-srv-');
    const cfgDir = join(dir, 'cfgdir');
    await mkdir(cfgDir, { recursive: true });
    const cfgPath = join(cfgDir, 'config.json');
    await saveConfig(migrate({ mode: 'paper' }), cfgPath);

    const paperRunner = new Runner(migrate({ mode: 'paper' }), dir);
    const auth = rpcAuth(paperRunner);
    // Temporarily register a strict test command in `commands` and remove `revoke` if present
    const prevStatus = commands.get('status');
    const prevRevoke = commands.get('revoke');
    commands.set('status', {
      description: 'test status',
      schema: z.object({ requiredFlag: z.boolean() }),
      execute: async (input) => ({ ok: true, input }),
    });
    commands.delete('revoke');

    await rpcServer(paperRunner, { pretty: false, configPath: cfgPath });
    const path = socketPath(dir, paperRunner.ipcSecret);
    try {
      // Invalid JSON (SyntaxError path)
      const sendRaw = (payload: string) =>
        new Promise<string>((resolve, reject) => {
          const s = createConnection(path);
          let buf = '';
          s.setEncoding('utf8');
          s.on('connect', () => s.write(payload));
          s.on('data', (chunk) => {
            buf += chunk;
            if (buf.includes('\n')) {
              s.end();
              resolve(buf);
            }
          });
          s.on('error', reject);
        });

      const badJson = JSON.parse(await sendRaw('{broken\n'));
      expect(badJson.error.data.code).toBe('CONFIG_INVALID');

      // Valid JSON but fails requestSchema (ZodError path, parsed.success === false)
      const badSchema = JSON.parse(
        await sendRaw(JSON.stringify({ jsonrpc: '1.0', id: 1, method: 'status' }) + '\n'),
      );
      expect(badSchema.error.data.code).toBe('CONFIG_INVALID');

      // Caller mode mismatch against paper runner (also exercises pinned === 'paper')
      await expect(
        rpcCall('status', { __context: { mode: 'live' } }, path, 15_000, auth),
      ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });

      // Unavailable method (!command && !execute)
      await expect(
        rpcCall('revoke', {}, path, 15_000, auth),
      ).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
        message: 'Unavailable method',
      });

      // Invalid runner input (command.schema.safeParse fails)
      await expect(
        rpcCall('status', { requiredFlag: 'nope' }, path, 15_000, auth),
      ).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
        message: 'Invalid runner input',
      });

      // Valid command execution + config.get alias transform
      const prevConfig = commands.get('config');
      commands.set('config', {
        description: 'test config',
        schema: z.object({ args: z.array(z.string()) }),
        execute: async (input) => input,
      });
      try {
        expect(
          await rpcCall('config.get', {}, path, 15_000, auth),
        ).toEqual({
          args: ['get'],
        });
      } finally {
        if (prevConfig) commands.set('config', prevConfig);
        else commands.delete('config');
      }

      // Oversized request buffer > MAX_RPC_BYTES destroys socket
      await new Promise<void>((resolve) => {
        const s = createConnection(path);
        s.on('error', () => {});
        s.once('close', () => resolve());
        s.once('connect', () => {
          s.write('a'.repeat(MAX_RPC_BYTES + 16));
        });
      });

      // readConfigFingerprint throws non-ENOENT error (ENOTDIR)
      await rm(cfgDir, { recursive: true, force: true });
      await writeFile(cfgDir, 'now-a-file');
      await expect(
        rpcCall('status', { requiredFlag: true }, path, 15_000, auth),
      ).rejects.toMatchObject({ code: 'INTERNAL' });

      // Restore cfgDir so runner.shutdown passes fingerprint check
      await unlink(cfgDir);
      await mkdir(cfgDir, { recursive: true });
      await saveConfig(migrate({ mode: 'paper' }), cfgPath);

      // runner.shutdown triggers setImmediate(() => void runner.shutdown())
      const origShutdown = paperRunner.shutdown.bind(paperRunner);
      let resolveShutdown!: () => void;
      const shutdownDone = new Promise<void>((r) => (resolveShutdown = r));
      vi.spyOn(paperRunner, 'shutdown').mockImplementation(async () => {
        await origShutdown();
        resolveShutdown();
      });
      expect(
        await rpcCall('runner.shutdown', {}, path, 15_000, auth),
      ).toEqual({
        stopping: true,
      });
      await shutdownDone;
    } finally {
      if (prevStatus) commands.set('status', prevStatus);
      else commands.delete('status');
      if (prevRevoke) commands.set('revoke', prevRevoke);
      await paperRunner.shutdown();
    }
  });

  test('rpcServer covers stopping connection/queue rejection, oversized non-mutation/receipt-failure/errorData, and destroyed socket skips', async () => {
    // 1. Stopping rejects both new connections and already-queued requests
    const dirStop = await makeDir('bloxwap-rpc-stop-');
    const rStop = new Runner(migrate({}), dirStop);
    const stopAuth = rpcAuth(rStop);
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((r) => (entered = r));
    const hold = new Promise<void>((r) => (release = r));
    const stopServer = await rpcServer(rStop, { pretty: false }, async () => {
      entered();
      await hold;
      return { ok: true };
    });
    const pStop = socketPath(dirStop, rStop.ipcSecret);
    const req1 = rpcCall('status', {}, pStop, 15_000, stopAuth);
    let shuttingDown: Promise<void> | undefined;
    try {
      await Promise.race([
        started,
        req1.then(() => {
          throw new Error('returned early');
        }),
      ]);
      // Queue a second request behind req1 via raw socket (stopping error responds with id: null).
      // Wait for the server socket's data event (which runs after rpcServer's listener queues req2)
      // before calling rStop.shutdown().
      const req2Queued = new Promise<void>((resolve) => {
        stopServer.once('connection', (srvSock) => {
          let received = '';
          srvSock.on('data', (chunk) => {
            received += chunk.toString('utf8');
            if (received.includes('\n')) resolve();
          });
        });
      });
      const req2Nonce = '0123456789abcdef0123456789abcdef';
      const req2Raw = new Promise<string>((resolve, reject) => {
        const s = createConnection(pStop);
        let buf = '';
        s.setEncoding('utf8');
        s.once('connect', () => {
          s.write(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 2,
              method: 'status',
              params: {
                __auth: {
                  nonce: req2Nonce,
                  mac: commandRequestMac(rStop.ipcSecret, req2Nonce, 'status'),
                },
              },
            }) + '\n',
          );
        });
        s.on('data', (chunk) => {
          buf += chunk;
          if (buf.includes('\n')) {
            s.end();
            resolve(buf);
          }
        });
        s.on('error', reject);
      });
      await Promise.race([req2Queued, req2Raw]);
      // Initiate shutdown -> sets stopping = true while req1 is running and req2 is queued
      shuttingDown = rStop.shutdown();
      // Connect a new client while stopping === true -> server destroys socket immediately
      await new Promise<void>((resolve) => {
        const s = createConnection(pStop);
        s.on('error', () => {});
        s.once('close', () => resolve());
      });
      release();
      await expect(req1).resolves.toEqual({ ok: true });
      expect(JSON.parse(await req2Raw).error.data.code).toBe(
        'RUNNER_NOT_RUNNING',
      );
    } finally {
      release();
      await req1.catch(() => {});
      await (shuttingDown ?? rStop.shutdown());
    }

    // 2. Oversized responses & errors + receipt persistence failure + destroyed sockets
    const dirBig = await makeDir('bloxwap-rpc-big-');
    const rBig = new Runner(migrate({}), dirBig);
    const bigAuth = rpcAuth(rBig);
    const huge = 'x'.repeat(1_100_000);
    const hugeErr = 'q '.repeat(300_000);
    let mode:
      | 'fence'
      | 'non-mutation-big'
      | 'mutation-big-fail'
      | 'mutation-big-destroyed'
      | 'err-with-outcome'
      | 'err-routed-no-outcome'
      | 'err-nonrouted-no-outcome'
      | 'err-destroyed' = 'non-mutation-big';
    let releaseSlow: (() => void) | undefined;
    let enteredSlow: (() => void) | undefined;

    const bigServer = await rpcServer(rBig, { pretty: false }, async () => {
      if (mode === 'fence') return { ok: true };
      if (mode === 'non-mutation-big') return { huge };
      if (mode === 'mutation-big-fail') return { huge };
      if (mode === 'mutation-big-destroyed') {
        await new Promise<void>((r) => {
          releaseSlow = r;
          enteredSlow?.();
        });
        return { huge };
      }
      if (mode === 'err-with-outcome')
        throw new AgentCliError('UPSTREAM_ERROR', 'big err', {
          outcome: 'partial',
          hugeErr,
        });
      if (mode === 'err-routed-no-outcome')
        throw new AgentCliError('UPSTREAM_ERROR', 'big err 2', { hugeErr });
      if (mode === 'err-nonrouted-no-outcome')
        throw new AgentCliError('UPSTREAM_ERROR', 'big err 3', { hugeErr });
      await new Promise<void>((r) => {
        releaseSlow = r;
        enteredSlow?.();
      });
      throw new AgentCliError('UPSTREAM_ERROR', 'late err');
    });
    let lastBigSocket: Socket | undefined;
    bigServer.on('connection', (sock) => {
      lastBigSocket = sock;
    });

    const pBig = socketPath(dirBig, rBig.ipcSecret);
    const origSetTimeout = Socket.prototype.setTimeout;
    let triggerTimeout: (() => void) | undefined;
    const timeoutSpy = vi
      .spyOn(Socket.prototype, 'setTimeout')
      .mockImplementation(function (
        this: Socket,
        ms: number,
        cb?: () => void,
      ) {
        if (ms === 5_000 && cb) triggerTimeout = cb;
        return origSetTimeout.call(this, ms, cb);
      });
    try {
      // Oversized non-mutation response -> CONFIG_INVALID
      mode = 'non-mutation-big';
      await expect(
        rpcCall('status', {}, pBig, 15_000, bigAuth),
      ).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
      });

      // Oversized error with details.outcome & writable results dir -> saved=true
      mode = 'err-with-outcome';
      await expect(
        rpcCall('order', { cloid: '0x1' }, pBig, 15_000, bigAuth),
      ).rejects.toMatchObject({
        code: 'UPSTREAM_ERROR',
        details: { outcome: 'partial', cloid: '0x1', resultPath: expect.any(String) },
      });

      // Oversized error on non-routed command ('config') without details.outcome -> outcome: undefined
      mode = 'err-nonrouted-no-outcome';
      await expect(
        rpcCall('config.get', {}, pBig, 15_000, bigAuth),
      ).rejects.toMatchObject({
        code: 'UPSTREAM_ERROR',
        details: { resultPath: expect.any(String) },
      });

      // Destroyed socket during oversized mutation response -> !socket.destroyed false at L273
      mode = 'mutation-big-destroyed';
      triggerTimeout = undefined;
      let slowReady = new Promise<void>((r) => (enteredSlow = r));
      const call1 = rpcCall('cancel', {}, pBig, 5_000, bigAuth);
      const timedOut1 = expect(call1).rejects.toMatchObject({
        code: 'NETWORK_ERROR',
      });
      await Promise.race([
        slowReady,
        call1.then(() => {
          throw new Error('returned early');
        }),
      ]);
      const srvSock1 = lastBigSocket!;
      const srvClosed1 = srvSock1.destroyed
        ? Promise.resolve()
        : new Promise<void>((r) => srvSock1.once('close', r));
      triggerTimeout!();
      await timedOut1;
      await srvClosed1;
      releaseSlow?.();

      // Destroyed socket during error -> !socket.destroyed false at L331
      mode = 'err-destroyed';
      triggerTimeout = undefined;
      slowReady = new Promise<void>((r) => (enteredSlow = r));
      const call2 = rpcCall('status', {}, pBig, 5_000, bigAuth);
      const timedOut2 = expect(call2).rejects.toMatchObject({
        code: 'NETWORK_ERROR',
      });
      await Promise.race([
        slowReady,
        call2.then(() => {
          throw new Error('returned early');
        }),
      ]);
      const srvSock2 = lastBigSocket!;
      const srvClosed2 = srvSock2.destroyed
        ? Promise.resolve()
        : new Promise<void>((r) => srvSock2.once('close', r));
      triggerTimeout!();
      await timedOut2;
      await srvClosed2;
      releaseSlow?.();

      // Synchronize on the serialized RPC queue so prior receipt writes finish before deleting `results/`.
      mode = 'fence';
      expect(await rpcCall('status', {}, pBig, 15_000, bigAuth)).toEqual({
        ok: true,
      });

      // Replace `results` directory with a regular file so atomicWrite fails!
      const resultsPath = join(dirBig, 'results');
      await rm(resultsPath, { recursive: true, force: true });
      await writeFile(resultsPath, 'block-dir');

      // Oversized mutation receipt persistence failure -> INTERNAL receiptUnavailable
      mode = 'mutation-big-fail';
      await expect(
        rpcCall('order', { cloid: '0x2' }, pBig, 15_000, bigAuth),
      ).rejects.toMatchObject({
        code: 'INTERNAL',
        details: { outcome: 'accepted', cloid: '0x2', receiptUnavailable: true },
      });

      // Oversized error on routed command without details.outcome & unwritable results -> saved=false, outcome:'unknown'
      mode = 'err-routed-no-outcome';
      await expect(
        rpcCall('order', { cloid: '0x3' }, pBig, 15_000, bigAuth),
      ).rejects.toMatchObject({
        code: 'UPSTREAM_ERROR',
        details: { outcome: 'unknown', cloid: '0x3', receiptUnavailable: true },
      });
    } finally {
      timeoutSpy.mockRestore();
      releaseSlow?.();
      await rBig.shutdown();
    }
  });

  test('rpcCall handles oversize response, chunked response, invalid response, and EOF without newline', async () => {
    const dir = await makeDir('bloxwap-rpc-call-');
    const path = socketPath(dir);
    let behavior: 'oversize' | 'chunked' | 'bad-id' | 'bad-version' | 'eof' =
      'chunked';
    const server: Server = createServer((socket) => {
      socket.once('data', () => {
        if (behavior === 'oversize') {
          socket.write('x'.repeat(MAX_RPC_BYTES + 32));
        } else if (behavior === 'chunked') {
          const full =
            JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: 1 } }) + '\n';
          socket.write(full.slice(0, 10));
          setImmediate(() => socket.write(full.slice(10)));
        } else if (behavior === 'bad-id') {
          socket.write(
            JSON.stringify({ jsonrpc: '2.0', id: 999, result: {} }) + '\n',
          );
        } else if (behavior === 'bad-version') {
          socket.write(
            JSON.stringify({ jsonrpc: '1.0', id: 1, result: {} }) + '\n',
          );
        } else {
          socket.end('partial-without-newline');
        }
      });
    });
    await new Promise<void>((res) => server.listen(path, res));
    try {
      behavior = 'chunked';
      expect(await rpcCall('status', {}, path)).toEqual({ ok: 1 });

      behavior = 'oversize';
      await expect(rpcCall('status', {}, path)).rejects.toMatchObject({
        code: 'NETWORK_ERROR',
        message: 'Oversize runner response',
      });

      behavior = 'bad-id';
      await expect(rpcCall('status', {}, path)).rejects.toThrow(
        'Invalid runner response',
      );

      behavior = 'bad-version';
      await expect(rpcCall('status', {}, path)).rejects.toThrow(
        'Invalid runner response',
      );

      behavior = 'eof';
      await expect(rpcCall('status', {}, path)).rejects.toMatchObject({
        code: 'NETWORK_ERROR',
        message: 'Runner disconnected; reconcile exchange state',
      });
    } finally {
      await new Promise<void>((res) => server.close(() => res()));
    }
  });

  test('routeToRunner handles paper mode, default configPath, and NETWORK_ERROR mutation enrichment', async () => {
    const dir = await makeDir('bloxwap-route-');
    const paperCfg = join(dir, 'paper.json');
    await saveConfig(migrate({ mode: 'paper' }), paperCfg);

    // context.paper === true -> { routed: false }
    expect(
      await routeToRunner('order', {}, { pretty: false, paper: true, configPath: paperCfg }),
    ).toEqual({ routed: false });

    // context.paper === undefined, config.mode === 'paper' -> { routed: false }
    expect(
      await routeToRunner('order', {}, { pretty: false, configPath: paperCfg }),
    ).toEqual({ routed: false });

    // Authenticated mock server + valid runner.pid at stateDir() to test default configPath and NETWORK_ERROR branches
    await mkdir(stateDir(), { recursive: true, mode: 0o700 });
    await saveConfig(migrate({ mode: 'live' }), join(stateDir(), 'config.json'));
    const routeSecret = 'c'.repeat(64);
    const routeToken = 'route-test-token';
    const pidFile = runnerPidPath('live');
    await writeFile(
      pidFile,
      JSON.stringify({
        pid: process.pid,
        startedAt: Date.now(),
        network: 'testnet',
        ready: true,
        token: routeToken,
        secret: routeSecret,
      }),
    );
    const path = socketPath(stateDir(), routeSecret);
    await unlink(path).catch(() => {});

    let replyMode: 'eof' | 'net-obj' | 'net-prim' | 'ok' = 'ok';
    const srv = createServer((socket) => {
      let buf = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk) => {
        buf += chunk;
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const req = JSON.parse(buf.slice(0, nl)) as {
            id: unknown;
            method: string;
            params: { nonce?: string };
          };
          buf = buf.slice(nl + 1);
          if (req.method === 'runner.ping') {
            socket.write(
              JSON.stringify({
                jsonrpc: '2.0',
                id: req.id,
                result: {
                  pid: process.pid,
                  proof: pingResponseMac(
                    routeSecret,
                    req.params.nonce!,
                    routeToken,
                    process.pid,
                  ),
                },
              }) + '\n',
            );
            continue;
          }
          if (replyMode === 'eof') {
            socket.end();
          } else if (replyMode === 'net-obj') {
            socket.write(
              JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                error: {
                  code: -32000,
                  message: 'upstream net err',
                  data: {
                    code: 'NETWORK_ERROR',
                    message: 'upstream net err',
                    details: { cloid: '0xfrom-details' },
                    retryable: true,
                  },
                },
              }) + '\n',
            );
          } else if (replyMode === 'net-prim') {
            socket.write(
              JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                error: {
                  code: -32000,
                  message: 'primitive details',
                  data: {
                    code: 'NETWORK_ERROR',
                    message: 'primitive details',
                    details: 'not-an-object',
                    retryable: true,
                  },
                },
              }) + '\n',
            );
          } else {
            socket.write(
              JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true } }) + '\n',
            );
          }
        }
      });
    });
    await new Promise<void>((res) => srv.listen(path, res));
    try {
      // Default configPath (context.configPath omitted)
      replyMode = 'ok';
      expect(await routeToRunner('status', {}, { pretty: false })).toEqual({
        routed: true,
        data: { ok: true },
      });

      // NETWORK_ERROR on mutation with undefined details -> uses input.cloid & input.intentId
      replyMode = 'eof';
      await expect(
        routeToRunner(
          'order',
          { cloid: '0xfrom-input', intentId: 'intent-1' },
          { pretty: false },
        ),
      ).rejects.toMatchObject({
        code: 'NETWORK_ERROR',
        retryable: false,
        details: {
          outcome: 'unknown',
          cloid: '0xfrom-input',
          intentId: 'intent-1',
        },
      });

      // NETWORK_ERROR on mutation with object details.cloid and no intentId -> uses details.cloid & null intentId
      replyMode = 'net-obj';
      await expect(
        routeToRunner('cancel', {}, { pretty: false }),
      ).rejects.toMatchObject({
        code: 'NETWORK_ERROR',
        retryable: false,
        details: {
          outcome: 'unknown',
          cloid: '0xfrom-details',
          intentId: null,
        },
      });

      // NETWORK_ERROR on mutation with non-object details and no cloid/intentId -> both null
      replyMode = 'net-prim';
      await expect(
        routeToRunner('modify', {}, { pretty: false }),
      ).rejects.toMatchObject({
        code: 'NETWORK_ERROR',
        retryable: false,
        details: {
          outcome: 'unknown',
          cloid: null,
          intentId: null,
        },
      });

      // NETWORK_ERROR on non-mutation routed command ('status') rethrows unmodified
      replyMode = 'eof';
      await expect(
        routeToRunner('status', {}, { pretty: false }),
      ).rejects.toMatchObject({
        code: 'NETWORK_ERROR',
        details: null,
      });
    } finally {
      await new Promise<void>((res) => srv.close(() => res()));
      await unlink(path).catch(() => {});
      await unlink(pidFile).catch(() => {});
    }
  });
});

describe('runner/subscriptions coverage', () => {
  test('Subscriptions handles all event streams, stopped guards, enqueue errors, reconnect without lastFill, invalid fills, and 10k eviction', async () => {
    const dir = await makeDir('bloxwap-subs-');
    const config = migrate({
      network: 'testnet',
      masterAddress: '0x' + 'd'.repeat(40),
      allowedMarkets: ['BTC'],
    });
    const runner = new Runner(config, dir);
    const scope = `testnet:${config.masterAddress!.toLowerCase()}`;
    const cursorFile = join(
      dir,
      `subscriptions-${createHash('sha256').update(scope).digest('hex')}.json`,
    );

    // 1. Corrupt cursor file -> rethrows non-ENOENT and calls stop()
    await writeFile(cursorFile, '{corrupt');
    const closeSpy = vi.fn(async () => {});
    const badCursorSubs = new Subscriptions(
      new Runner(config, dir),
      {
        subscribe: async () => ({ unsubscribe: async () => {} }),
        onState: () => {},
        close: closeSpy,
        gap: async () => [],
      },
      async () => {},
    );
    await expect(badCursorSubs.start()).rejects.toThrow();
    expect(closeSpy).toHaveBeenCalledTimes(1);
    await unlink(cursorFile);

    // 2. Corrupt events.jsonl -> journalTids throws CONFIG_INVALID
    const badEventsDir = await makeDir('bloxwap-subs-badev-');
    await writeFile(join(badEventsDir, 'events.jsonl'), '{bad-json\n');
    const badJournalSubs = new Subscriptions(
      new Runner(config, badEventsDir),
      {
        subscribe: async () => ({ unsubscribe: async () => {} }),
        onState: () => {},
        close: async () => {},
        gap: async () => [],
      },
      async () => {},
    );
    await expect(badJournalSubs.start()).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: 'Cannot recover subscription journal',
    });

    // 3. Full subscription stream & error handling
    const listeners = new Map<string, (data: unknown) => void>();
    let stateCb: (state: string) => void = () => {};
    const gapCalls: (number | undefined)[] = [];
    const emitted: { type: string; data: unknown }[] = [];
    let failEmitType: string | null = null;
    let failErrorEmit = false;

    const manager = new Subscriptions(
      runner,
      {
        subscribe: async (type, _params, listener) => {
          listeners.set(type, listener);
          return { unsubscribe: async () => {} };
        },
        onState: (listener) => {
          stateCb = listener;
        },
        close: async () => {},
        gap: async (startTime) => {
          gapCalls.push(startTime);
          return [];
        },
      },
      async (type, data) => {
        if (type === failEmitType) throw new Error('emit failed');
        if (type === 'error' && failErrorEmit) throw new Error('error emit failed');
        emitted.push({ type, data });
      },
    );

    await manager.start();

    // Reconnect when lastFill is null -> gap called with Date.now() - 60_000 fallback
    stateCb('reconnecting');
    stateCb('connected');
    await manager.flush();
    expect(gapCalls.length).toBe(2);
    expect(typeof gapCalls[1]).toBe('number');

    // userFills stream
    listeners.get('userFills')!({ fills: [{ tid: 10, time: 1000 }] });
    // userEvents stream: with fills, without fills, null, primitive
    listeners.get('userEvents')!({ fills: [{ tid: 11, time: 1001 }] });
    listeners.get('userEvents')!({ funding: true });
    listeners.get('userEvents')!(null);
    listeners.get('userEvents')!('primitive');
    // orderUpdates stream
    listeners.get('orderUpdates')!({ oid: 5 });
    // clearinghouseState stream
    listeners.get('clearinghouseState')!({ margin: '100' });
    // allMids stream (ignored else branch)
    listeners.get('allMids')!({ BTC: '50000' });
    await manager.flush();

    expect(emitted.map((e) => e.type)).toEqual([
      'runner_state',
      'fill',
      'fill',
      'order_update',
      'position_change',
    ]);

    // Invalid fill identity validation
    for (const bad of [
      { tid: -1, time: 1 },
      { tid: 1.5, time: 1 },
      { tid: 1, time: -1 },
      { tid: 1, time: Number.NaN },
    ]) {
      await expect(manager.fill(bad)).rejects.toMatchObject({
        code: 'UPSTREAM_ERROR',
        message: 'Invalid fill identity',
      });
    }

    // enqueue catch emits normalized error event
    failEmitType = 'order_update';
    listeners.get('orderUpdates')!({ oid: 6 });
    await manager.flush();
    expect(emitted.at(-1)?.type).toBe('error');

    // When emit('error') also throws, this.queue rejects -> stop() catches via this.queue.catch(() => {})
    failErrorEmit = true;
    listeners.get('orderUpdates')!({ oid: 7 });
    await runner.shutdown();

    // Stopped guards ignore late state and subscription callbacks
    stateCb('connected');
    listeners.get('userFills')!({ fills: [{ tid: 99, time: 9999 }] });

    // 4. 10,000 seen eviction branch
    const dirEvict = await makeDir('bloxwap-subs-evict-');
    const evictRunner = new Runner(config, dirEvict);
    const evictCursor = join(
      dirEvict,
      `subscriptions-${createHash('sha256').update(scope).digest('hex')}.json`,
    );
    await writeFile(
      evictCursor,
      JSON.stringify({
        scope,
        seen: Array.from({ length: 10_000 }, (_, i) => i + 1),
        lastFill: 10_000,
      }),
    );
    const evictSubs = new Subscriptions(
      evictRunner,
      {
        subscribe: async () => ({ unsubscribe: async () => {} }),
        onState: () => {},
        close: async () => {},
        gap: async () => [],
      },
      async () => {},
    );
    await evictSubs.start();
    await evictSubs.fill({ tid: 10_001, time: 10_001 });
    const persisted = JSON.parse(await readFile(evictCursor, 'utf8')) as {
      seen: number[];
    };
    expect(persisted.seen).toHaveLength(10_000);
    expect(persisted.seen[0]).toBe(2);
    expect(persisted.seen.at(-1)).toBe(10_001);
    await evictRunner.shutdown();
  });
});
