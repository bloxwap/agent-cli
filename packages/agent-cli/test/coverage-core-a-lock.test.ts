import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  execFileSync: vi.fn<(cmd: string, args: string[]) => string>(),
  readFileSync: vi.fn<(path: string) => string>(),
  readFileEnoentSuffix: '',
  unlinkDeadErrorCode: '' as '' | 'ENOENT' | 'EACCES',
  failRenameOnce: false,
  failUnlinkTmp: false,
  failUnlinkClaim: false,
  linkErrorCode: '' as '' | 'EACCES' | 'EEXIST_ONCE',
  statLockErrorCode: '' as '' | 'ENOENT_ONCE' | 'EACCES',
}));

vi.mock('node:child_process', async (importOriginal) => {
  const cp = await importOriginal<typeof import('node:child_process')>();
  return {
    ...cp,
    execFileSync: (cmd: string, args: string[]) => mocks.execFileSync(cmd, args),
  };
});

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    readFileSync: (path: string, ...rest: unknown[]) => {
      if (typeof path === 'string' && path.startsWith('/proc/')) {
        return mocks.readFileSync(path);
      }
      return (fs.readFileSync as (...a: unknown[]) => unknown)(path, ...rest);
    },
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...fs,
    open: async (...args: Parameters<typeof fs.open>) => {
      const handle = await fs.open(...args);
      handle.sync = async () => {};
      return handle;
    },
    readFile: async (
      path: Parameters<typeof fs.readFile>[0],
      options?: Parameters<typeof fs.readFile>[1],
    ) => {
      const text = String(path);
      if (mocks.readFileEnoentSuffix && text.endsWith(mocks.readFileEnoentSuffix)) {
        const err = new Error('missing contender') as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        throw err;
      }
      return fs.readFile(path, options as 'utf8');
    },
    unlink: async (path: Parameters<typeof fs.unlink>[0]) => {
      const text = String(path);
      if (mocks.unlinkDeadErrorCode && text.endsWith('dead-contender.json')) {
        const code = mocks.unlinkDeadErrorCode;
        mocks.unlinkDeadErrorCode = '';
        const err = new Error(`unlink ${code}`) as NodeJS.ErrnoException;
        err.code = code;
        throw err;
      }
      if (mocks.failUnlinkTmp && text.endsWith('.tmp')) {
        throw new Error('unlink tmp failed');
      }
      if (mocks.failUnlinkClaim && text.includes('.claims/') && text.endsWith('.json')) {
        throw new Error('unlink claim failed');
      }
      return fs.unlink(path);
    },
    rename: async (from: string, to: string) => {
      if (mocks.failRenameOnce) {
        mocks.failRenameOnce = false;
        throw new Error('rename claim failed');
      }
      return fs.rename(from, to);
    },
    link: async (existing: string, newPath: string) => {
      if (mocks.linkErrorCode === 'EACCES') {
        mocks.linkErrorCode = '';
        const err = new Error('link denied') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      if (mocks.linkErrorCode === 'EEXIST_ONCE') {
        mocks.linkErrorCode = '';
        const err = new Error('link exists') as NodeJS.ErrnoException;
        err.code = 'EEXIST';
        throw err;
      }
      return fs.link(existing, newPath);
    },
    stat: async (path: Parameters<typeof fs.stat>[0]) => {
      const text = String(path);
      if (mocks.statLockErrorCode && text.endsWith('.lock')) {
        const code = mocks.statLockErrorCode;
        if (code === 'ENOENT_ONCE') {
          mocks.statLockErrorCode = '';
          const err = new Error('gone') as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          throw err;
        }
        mocks.statLockErrorCode = '';
        const err = new Error('stat denied') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return fs.stat(path);
    },
  };
});

async function withPlatform<T>(platform: NodeJS.Platform, fn: () => Promise<T>): Promise<T> {
  const original = process.platform;
  Object.defineProperty(process, 'platform', {
    value: platform,
    configurable: true,
  });
  try {
    return await fn();
  } finally {
    Object.defineProperty(process, 'platform', {
      value: original,
      configurable: true,
    });
  }
}

async function loadFreshLock() {
  vi.resetModules();
  return import('../src/core/lock.js');
}

afterEach(() => {
  mocks.execFileSync.mockReset();
  mocks.readFileSync.mockReset();
  mocks.readFileEnoentSuffix = '';
  mocks.unlinkDeadErrorCode = '';
  mocks.failRenameOnce = false;
  mocks.failUnlinkTmp = false;
  mocks.failUnlinkClaim = false;
  mocks.linkErrorCode = '';
  mocks.statLockErrorCode = '';
  vi.restoreAllMocks();
});

describe('core/lock Linux /proc & getconf branches', () => {
  test('processStartMs caches non-linux null result', async () => {
    await withPlatform('darwin', async () => {
      const lock = await loadFreshLock();
      expect(lock.processStartMs(process.pid)).toBeNull();
      // Second call hits cachedClockTicks !== undefined.
      expect(lock.processStartMs(process.pid)).toBeNull();
    });
  });

  test('processStartMs computes Linux start time, caches ticks/btime, handles malformed/missing /proc/<pid>/stat, and holderState detects reused vs live', async () => {
    await withPlatform('linux', async () => {
      mocks.execFileSync.mockReturnValue('100\n');
      mocks.readFileSync.mockImplementation((path: string) => {
        if (path === '/proc/stat') return 'cpu 0 0 0\nbtime 1700000000\n';
        if (path === `/proc/${process.pid}/stat`) {
          const fields = ['S', ...Array(18).fill('0'), '5000', '0'];
          return `${process.pid} (node (worker)) ${fields.join(' ')}`;
        }
        if (path === '/proc/9001/stat') return '9001 (short) S 0';
        throw new Error('ENOENT');
      });

      const lock = await loadFreshLock();
      const expectedMs = (1700000000 + 5000 / 100) * 1000;
      expect(lock.processStartMs(process.pid)).toBe(expectedMs);
      // Second call uses cachedClockTicks and cachedBootTime.
      expect(lock.processStartMs(process.pid)).toBe(expectedMs);
      expect(mocks.execFileSync).toHaveBeenCalledTimes(1);

      // holderState returns 'reused' when process started > createdAt + 5000, 'live' otherwise.
      expect(
        lock.holderState({
          pid: process.pid,
          createdAt: expectedMs - 10_000,
          token: 'old',
        }),
      ).toBe('reused');
      expect(
        lock.holderState({
          pid: process.pid,
          createdAt: expectedMs,
          token: 'cur',
        }),
      ).toBe('live');

      // Malformed /proc/<pid>/stat where rest[19] is undefined -> NaN -> null.
      expect(lock.processStartMs(9001)).toBeNull();
      // Missing /proc/<pid>/stat throws -> catch returns null.
      expect(lock.processStartMs(9002)).toBeNull();
    });
  });

  test('getClockTicks handles zero, non-integer, and throwing getconf', async () => {
    await withPlatform('linux', async () => {
      mocks.execFileSync.mockReturnValue('0\n');
      let lock = await loadFreshLock();
      expect(lock.processStartMs(1)).toBeNull();

      mocks.execFileSync.mockReturnValue('not-a-number\n');
      lock = await loadFreshLock();
      expect(lock.processStartMs(1)).toBeNull();

      mocks.execFileSync.mockImplementation(() => {
        throw new Error('getconf missing');
      });
      lock = await loadFreshLock();
      expect(lock.processStartMs(1)).toBeNull();
    });
  });

  test('getBootTime handles missing btime line and unreadable /proc/stat', async () => {
    await withPlatform('linux', async () => {
      mocks.execFileSync.mockReturnValue('100\n');
      mocks.readFileSync.mockReturnValue('cpu 0 0 0\n');
      let lock = await loadFreshLock();
      expect(lock.processStartMs(1)).toBeNull();

      mocks.readFileSync.mockImplementation(() => {
        throw new Error('no proc');
      });
      lock = await loadFreshLock();
      expect(lock.processStartMs(1)).toBeNull();
    });
  });
});

describe('core/lock filesystem race and error branches', () => {
  test('claims handles raced ENOENT read, dead-contender unlink ENOENT, and dead-contender unlink EACCES', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bloxwap-cov-lock-'));
    try {
      const lock = await loadFreshLock();
      const lockPath = join(dir, 'race.lock');
      const claimsDir = `${lockPath}.claims`;
      await mkdir(claimsDir, { recursive: true });

      // Raced ENOENT when reading a contender file returns null cleanly.
      await writeFile(join(claimsDir, 'vanished.json'), '{}');
      mocks.readFileEnoentSuffix = 'vanished.json';
      const lease1 = await lock.acquireFileLock(lockPath);
      await lease1.release();
      mocks.readFileEnoentSuffix = '';
      await rm(join(claimsDir, 'vanished.json'), { force: true });

      // Dead contender whose unlink throws ENOENT is swallowed cleanly.
      const deadClaim = JSON.stringify({
        pid: 1073741824,
        createdAt: 1,
        token: 'dead-contender',
        ticket: 1,
      });
      await writeFile(join(claimsDir, 'dead-contender.json'), deadClaim);
      mocks.unlinkDeadErrorCode = 'ENOENT';
      const lease2 = await lock.acquireFileLock(lockPath);
      await lease2.release();

      // Dead contender whose unlink throws EACCES rethrows.
      await writeFile(join(claimsDir, 'dead-contender.json'), deadClaim);
      mocks.unlinkDeadErrorCode = 'EACCES';
      await expect(lock.acquireFileLock(lockPath)).rejects.toMatchObject({
        code: 'EACCES',
      });
    } finally {
      mocks.readFileEnoentSuffix = '';
      mocks.unlinkDeadErrorCode = '';
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('publishClaim cleans up temp file when rename fails even if unlink rejects', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bloxwap-cov-lock-'));
    try {
      const lock = await loadFreshLock();
      mocks.failRenameOnce = true;
      mocks.failUnlinkTmp = true;
      await expect(lock.acquireFileLock(join(dir, 'pub.lock'))).rejects.toThrow(
        'rename claim failed',
      );
    } finally {
      mocks.failRenameOnce = false;
      mocks.failUnlinkTmp = false;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('acquireFileLock handles link non-EEXIST, link EEXIST + stat ENOENT retry, link EEXIST + stat EACCES, and unlink catch callbacks', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bloxwap-cov-lock-'));
    try {
      const lock = await loadFreshLock();

      // link throws EACCES + unlink(temporary) rejects + outer catch unlink(claimPath) rejects.
      mocks.linkErrorCode = 'EACCES';
      mocks.failUnlinkTmp = true;
      mocks.failUnlinkClaim = true;
      await expect(lock.acquireFileLock(join(dir, 'eacces.lock'))).rejects.toMatchObject({
        code: 'EACCES',
      });
      mocks.failUnlinkTmp = false;
      mocks.failUnlinkClaim = false;

      // link throws EEXIST once on missing lockPath -> readLock null -> stat throws ENOENT -> retries and acquires;
      // then release() runs while unlink(claimPath) rejects (exercises release finally .catch(() => {})).
      mocks.linkErrorCode = 'EEXIST_ONCE';
      mocks.statLockErrorCode = 'ENOENT_ONCE';
      const lease = await lock.acquireFileLock(join(dir, 'retry.lock'));
      mocks.failUnlinkClaim = true;
      await lease.release();
      mocks.failUnlinkClaim = false;

      // link throws EEXIST -> readLock null -> stat throws EACCES -> rethrows.
      mocks.linkErrorCode = 'EEXIST_ONCE';
      mocks.statLockErrorCode = 'EACCES';
      await expect(lock.acquireFileLock(join(dir, 'statfail.lock'))).rejects.toMatchObject({
        code: 'EACCES',
      });
    } finally {
      mocks.linkErrorCode = '';
      mocks.statLockErrorCode = '';
      mocks.failUnlinkTmp = false;
      mocks.failUnlinkClaim = false;
      await rm(dir, { recursive: true, force: true });
    }
  });
});
