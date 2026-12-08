import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';

const hooks = vi.hoisted(() => ({
  zeroReadPath: '',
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
    open: async (path: string, flags?: string | number, mode?: number) => {
      const handle = await fs.open(path, flags, mode);
      handle.sync = async () => {};
      if (String(path) === hooks.zeroReadPath && flags === 'a+') {
        const originalRead = handle.read.bind(handle);
        handle.read = (async (
          buffer: NodeJS.ArrayBufferView,
          offset?: number | null,
          length?: number | null,
          position?: number | null,
        ) => {
          void offset;
          void length;
          void position;
          if (hooks.zeroReadPath === String(path)) {
            hooks.zeroReadPath = '';
            return { bytesRead: 0, buffer };
          }
          return originalRead(buffer, offset, length, position);
        }) as typeof handle.read;
      }
      return handle;
    },
  };
});

import { appendJournal, appendOnce } from '../src/core/journal.js';

afterEach(() => {
  hooks.zeroReadPath = '';
  hooks.failStatPath = '';
});

describe('core/journal fs error branches', () => {
  test('appendOnce breaks cleanly when file.read returns 0 bytes during crash-recovery scan', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bloxwap-cov-journal-'));
    const path = join(dir, 'events.jsonl');
    try {
      await appendJournal(path, { eventId: 'other', v: 1 });
      const indexDir = `${path}.index`;
      await mkdir(indexDir, { recursive: true });
      const key = createHash('sha256').update('evt-zero').digest('hex');
      await writeFile(join(indexDir, `${key}.json`), JSON.stringify({ offset: 0 }));

      hooks.zeroReadPath = path;
      const result = await appendOnce<{ eventId?: string; v: number }>(
        path,
        'evt-zero',
        async () => ({ v: 2 }),
      );
      expect(result).toEqual({ eventId: 'evt-zero', v: 2 });
    } finally {
      hooks.zeroReadPath = '';
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('appendOnce rethrows non-ENOENT stat error when creating a fresh reservation', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bloxwap-cov-journal-'));
    const path = join(dir, 'stat-fail.jsonl');
    try {
      hooks.failStatPath = path;
      await expect(
        appendOnce<{ eventId?: string; v: number }>(
          path,
          'evt-stat',
          async () => ({ v: 1 }),
          { skipRepair: true },
        ),
      ).rejects.toMatchObject({ code: 'EACCES' });
    } finally {
      hooks.failStatPath = '';
      await rm(dir, { recursive: true, force: true });
    }
  });
});
