import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { vi } from 'vitest';

const REAL_FETCH_KEY = Symbol.for('bloxwap.test.realFetch');
const LOCK_CONTENDERS_KEY = Symbol.for('bloxwap.test.lockContenders');

export const unmockedFetch: typeof fetch = async () => {
  throw new Error('Unit test attempted an unmocked network request');
};

export function recordRealFetch(fn: typeof fetch): void {
  const globalStore = globalThis as Record<PropertyKey, unknown>;
  if (!globalStore[REAL_FETCH_KEY]) globalStore[REAL_FETCH_KEY] = fn;
}

export function getRealFetch(): typeof fetch {
  const fn = (globalThis as Record<PropertyKey, unknown>)[REAL_FETCH_KEY];
  if (typeof fn !== 'function')
    throw new Error('Real fetch was not captured before test setup');
  return fn as typeof fetch;
}

export function restoreUnmockedFetch(): void {
  vi.stubGlobal('fetch', unmockedFetch);
}

/**
 * Allocate a short temporary directory suitable for Unix domain sockets so
 * nested `run.sock` paths stay well below macOS's 104-byte `sun_path` limit
 * regardless of the host `TMPDIR` or `RUNNER_TEMP`.
 */
export async function makeSocketTempDir(prefix = 'bw-'): Promise<string> {
  const root = process.platform === 'win32' ? tmpdir() : '/tmp';
  return mkdtemp(join(root, prefix));
}

type LockContenderRegistry = Map<string, Set<() => void>>;

function lockContenderRegistry(): LockContenderRegistry {
  const globalStore = globalThis as Record<PropertyKey, unknown>;
  let registry = globalStore[LOCK_CONTENDERS_KEY] as
    | LockContenderRegistry
    | undefined;
  if (!registry) {
    registry = new Map();
    globalStore[LOCK_CONTENDERS_KEY] = registry;
  }
  return registry;
}

export function notifyLockContender(lockPath: string): void {
  const resolved = resolve(lockPath);
  const registry = lockContenderRegistry();
  const waiters = registry.get(resolved);
  if (!waiters) return;
  registry.delete(resolved);
  for (const wake of waiters) wake();
}

export function waitForLockContender(lockPath: string): Promise<void> {
  const resolved = resolve(lockPath);
  return new Promise((resolvePromise) => {
    const registry = lockContenderRegistry();
    let waiters = registry.get(resolved);
    if (!waiters) {
      waiters = new Set();
      registry.set(resolved, waiters);
    }
    waiters.add(resolvePromise);
  });
}
