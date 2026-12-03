import { vi } from 'vitest';

// Non-durability unit tests still perform real atomic temp writes, permissions,
// renames, locking, and recovery, while skipping APFS fsync barriers. Real
// fsync ordering and failure semantics are verified in the `durability` project.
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
