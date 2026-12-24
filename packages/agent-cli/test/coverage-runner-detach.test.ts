import { afterEach, describe, expect, test, vi } from 'vitest';
import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HolderState } from '../src/core/lock.js';

const hooks = vi.hoisted(() => ({
  unref: vi.fn(),
  spawn: vi.fn(),
  failAtomicWrite: false,
  holderOverride: null as HolderState | null,
}));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: (...args: unknown[]) => {
    hooks.spawn(...args);
    return { unref: hooks.unref };
  },
}));

vi.mock('../src/core/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/config.js')>();
  return {
    ...actual,
    atomicWrite: async (path: string, content: string) => {
      if (hooks.failAtomicWrite) {
        hooks.failAtomicWrite = false;
        throw new Error('simulated atomicWrite failure');
      }
      return actual.atomicWrite(path, content);
    },
  };
});

vi.mock('../src/core/lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/lock.js')>();
  return {
    ...actual,
    holderState: (
      ...args: Parameters<typeof actual.holderState>
    ): HolderState => {
      if (hooks.holderOverride) return hooks.holderOverride;
      return actual.holderState(...args);
    },
  };
});

import {
  Runner,
  detachRunner,
  runnerPidPath,
  runningInfo,
  setActiveRunner,
} from '../src/runner/lifecycle.js';
import { atomicWrite, migrate, stateDir } from '../src/core/config.js';

const tempDirs: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  hooks.unref.mockClear();
  hooks.spawn.mockClear();
  hooks.failAtomicWrite = false;
  hooks.holderOverride = null;
  setActiveRunner(undefined);
  while (tempDirs.length) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('runner/lifecycle detachRunner and mocked failure paths', () => {
  test('detachRunner returns existing runner with default pid path', async () => {
    await mkdir(stateDir(), { recursive: true, mode: 0o700 });
    const defaultPid = runnerPidPath();
    await writeFile(
      defaultPid,
      JSON.stringify({
        pid: process.pid,
        startedAt: Date.now(),
        network: 'testnet',
        ready: false,
        token: 'existing-tok',
      }),
    );
    try {
      const info = await detachRunner(['--foo']);
      expect(info.token).toBe('existing-tok');
      expect(hooks.spawn).not.toHaveBeenCalled();
    } finally {
      await unlink(defaultPid).catch(() => {});
    }
  });

  test('detachRunner spawns uncompiled child, polls until ready, and returns ready info', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bloxwap-detach-ready-'));
    tempDirs.push(dir);
    const pidPath = join(dir, 'runner.pid');
    const runner = new Runner(migrate({}), dir);

    const origSetTimeout = globalThis.setTimeout;
    let pollSleeps = 0;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      if (ms === 50 && pollSleeps === 0) {
        pollSleeps++;
        runner.info.ready = true;
        setActiveRunner(runner);
        void atomicWrite(pidPath, JSON.stringify(runner.info)).finally(() =>
          fn(...args),
        );
        return 0 as unknown as NodeJS.Timeout;
      }
      return origSetTimeout(fn, ms, ...args);
    }) as typeof setTimeout);

    const info = await detachRunner(['--network', 'testnet'], pidPath);
    expect(info.ready).toBe(true);
    expect(info.token).toBe(runner.info.token);
    expect(hooks.spawn).toHaveBeenCalledWith(
      process.execPath,
      [process.argv[1], 'run', '--network', 'testnet'],
      expect.objectContaining({ detached: true, stdio: 'ignore' }),
    );
    expect(hooks.unref).toHaveBeenCalledTimes(1);
  });

  test('detachRunner handles compiled bun binary args and throws on readiness timeout', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bloxwap-detach-timeout-'));
    tempDirs.push(dir);
    const pidPath = join(dir, 'runner.pid');

    const versions = process.versions as Record<string, string | undefined>;
    const prevBun = versions.bun;
    const origIncludes = String.prototype.includes;
    versions.bun = '1.2.0';
    vi.spyOn(String.prototype, 'includes').mockImplementation(function (
      this: string,
      search: string,
      pos?: number,
    ) {
      if (search === '/$bunfs/') return true;
      return origIncludes.call(this, search, pos);
    });

    vi.spyOn(globalThis, 'setTimeout').mockImplementation(
      ((fn: (...args: unknown[]) => void) => {
        queueMicrotask(fn);
        return 0 as unknown as NodeJS.Timeout;
      }) as typeof setTimeout,
    );
    try {
      await expect(detachRunner(['--paper'], pidPath)).rejects.toMatchObject({
        code: 'RUNNER_NOT_RUNNING',
        message: 'Detached runner did not become ready',
      });
      expect(hooks.spawn).toHaveBeenCalledWith(
        process.execPath,
        ['run', '--paper'],
        expect.objectContaining({ detached: true, stdio: 'ignore' }),
      );
      expect(hooks.unref).toHaveBeenCalledTimes(1);
    } finally {
      if (prevBun === undefined) delete versions.bun;
      else versions.bun = prevBun;
    }
  });

  test('Runner.start releases ownership lease when atomicWrite fails', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bloxwap-atomic-fail-'));
    tempDirs.push(dir);
    const runner = new Runner(migrate({}), dir);
    hooks.failAtomicWrite = true;
    await expect(
      runner.start(async () => ({
        address: ('0x' + 'a'.repeat(40)) as `0x${string}`,
        signTypedData: async () => '0x1' as `0x${string}`,
      })),
    ).rejects.toThrow('simulated atomicWrite failure');
  });

  test('runningInfo returns null when holderState reports reused', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bloxwap-reused-'));
    tempDirs.push(dir);
    const pidPath = join(dir, 'runner.pid');
    await writeFile(
      pidPath,
      JSON.stringify({
        pid: process.pid,
        startedAt: Date.now(),
        network: 'testnet',
        ready: true,
        token: 'reused-tok',
      }),
    );
    hooks.holderOverride = 'reused';
    expect(await runningInfo(pidPath)).toBeNull();
  });
});
