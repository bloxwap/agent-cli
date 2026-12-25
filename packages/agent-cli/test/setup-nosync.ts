import { AsyncLocalStorage } from 'node:async_hooks';
import { resolve } from 'node:path';
import { vi } from 'vitest';
import { notifyLockContender } from './test-helpers.js';

// Non-durability unit tests still perform real atomic temp writes, permissions,
// renames, and recovery, while skipping APFS fsync barriers and replacing
// multi-syscall bakery file locks with an in-process per-path async mutex.
// Real fsync ordering and bakery file-lock semantics are verified in `durability`.
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...fs,
    open: async (...args: Parameters<typeof fs.open>) => {
      const handle = await fs.open(...args);
      handle.sync = async () => {};
      return handle;
    },
  };
});

vi.mock('../src/core/lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/lock.js')>();
  const lockTails = new Map<string, Promise<void>>();
  const heldLocks = new AsyncLocalStorage<Set<string>>();
  return {
    ...actual,
    withFileLock: async <T>(
      inputPath: string,
      operation: () => Promise<T>,
    ): Promise<T> => {
      const lockPath = resolve(inputPath);
      const held = heldLocks.getStore();
      if (held?.has(lockPath)) return operation();
      const existing = lockTails.get(lockPath);
      const previous = existing ?? Promise.resolve();
      let release!: () => void;
      const current = new Promise<void>((r) => {
        release = r;
      });
      const nextTail = previous.then(() => current);
      lockTails.set(lockPath, nextTail);
      if (existing) notifyLockContender(lockPath);
      await previous;
      try {
        return await heldLocks.run(
          new Set([...(held ?? []), lockPath]),
          operation,
        );
      } finally {
        if (lockTails.get(lockPath) === nextTail) lockTails.delete(lockPath);
        release();
      }
    },
  };
});
