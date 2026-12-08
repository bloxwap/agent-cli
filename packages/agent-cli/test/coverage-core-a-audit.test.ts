import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';

const hooks = vi.hoisted(() => ({
  failStatPath: '',
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...fs,
    stat: async (path: Parameters<typeof fs.stat>[0]) => {
      if (String(path) === hooks.failStatPath) {
        const err = new Error('permission denied') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return fs.stat(path);
    },
    open: async (...args: Parameters<typeof fs.open>) => {
      const handle = await fs.open(...args);
      handle.sync = async () => {};
      return handle;
    },
  };
});

import { AuditStore } from '../src/core/audit.js';

afterEach(() => {
  hooks.failStatPath = '';
});

describe('core/audit stat failure branch', () => {
  test('AuditStore.fingerprint rethrows non-ENOENT stat errors and pending catch handles rejection', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bloxwap-cov-audit-'));
    const path = join(dir, 'audit.jsonl');
    try {
      hooks.failStatPath = path;
      const store = new AuditStore(path);
      await expect(
        store.append('intent', { ok: true }, { intentId: 'i1' }),
      ).rejects.toMatchObject({ code: 'EACCES' });
      await store.flush();
    } finally {
      hooks.failStatPath = '';
      await rm(dir, { recursive: true, force: true });
    }
  });
});
