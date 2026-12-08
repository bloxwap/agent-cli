import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';

const hooks = vi.hoisted(() => ({
  failWrite: false,
  failRename: false,
  failDirSync: false,
  failUnlink: false,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...fs,
    open: async (path: string, flags?: string | number, mode?: number) => {
      const handle = await fs.open(path, flags, mode);
      const isTmp = String(path).endsWith('.tmp');
      return {
        writeFile: async (data: string) => {
          if (isTmp && hooks.failWrite) throw new Error('Injected write failure');
          await handle.writeFile(data);
        },
        sync: async () => {
          if (!isTmp && hooks.failDirSync)
            throw new Error('Injected dir sync failure');
        },
        close: () => handle.close(),
      };
    },
    rename: async (from: string, to: string) => {
      if (hooks.failRename) throw new Error('Injected rename failure');
      await fs.rename(from, to);
    },
    unlink: async (path: string) => {
      if (hooks.failUnlink) throw new Error('Injected unlink failure');
      await fs.unlink(path);
    },
  };
});

import { atomicWrite, syncDirectory } from '../src/core/files.js';

afterEach(() => {
  hooks.failWrite = false;
  hooks.failRename = false;
  hooks.failDirSync = false;
  hooks.failUnlink = false;
});

describe('core/files error and win32 branches', () => {
  test('syncDirectory returns early on win32 without opening directory', async () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', {
      value: 'win32',
      configurable: true,
    });
    try {
      await expect(syncDirectory('/nonexistent-win32-dir')).resolves.toBeUndefined();
    } finally {
      Object.defineProperty(process, 'platform', {
        value: originalPlatform,
        configurable: true,
      });
    }
  });

  test('atomicWrite swallows unlink failure after write failure', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bloxwap-cov-files-'));
    try {
      hooks.failWrite = true;
      hooks.failUnlink = true;
      await expect(atomicWrite(join(dir, 'a.json'), 'data')).rejects.toThrow(
        'Injected write failure',
      );
    } finally {
      hooks.failWrite = false;
      hooks.failUnlink = false;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('atomicWrite rethrows rename failure and cleans up temp file even if unlink fails', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bloxwap-cov-files-'));
    try {
      hooks.failRename = true;
      hooks.failUnlink = true;
      await expect(atomicWrite(join(dir, 'b.json'), 'data')).rejects.toThrow(
        'Injected rename failure',
      );
    } finally {
      hooks.failRename = false;
      hooks.failUnlink = false;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('atomicWrite reports uncertain durability when directory sync fails after rename', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bloxwap-cov-files-'));
    try {
      hooks.failDirSync = true;
      await expect(atomicWrite(join(dir, 'c.json'), 'data')).rejects.toMatchObject({
        code: 'NETWORK_ERROR',
        retryable: false,
        details: { outcome: 'unknown' },
      });
    } finally {
      hooks.failDirSync = false;
      await rm(dir, { recursive: true, force: true });
    }
  });
});
