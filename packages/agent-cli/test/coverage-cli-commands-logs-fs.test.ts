import { afterEach, expect, test, vi } from 'vitest';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const fsHooks = vi.hoisted(() => ({
  statBehavior: null as
    | null
    | ((
        path: string,
        real: typeof import('node:fs/promises').stat,
      ) => ReturnType<typeof import('node:fs/promises').stat>),
  handleStatSize: null as null | number,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...real,
    stat: (async (...args: Parameters<typeof real.stat>) => {
      const target = String(args[0]);
      if (fsHooks.statBehavior) {
        return fsHooks.statBehavior(target, real.stat);
      }
      return real.stat(...args);
    }) as typeof real.stat,
    open: (async (...args: Parameters<typeof real.open>) => {
      const handle = await real.open(...args);
      handle.sync = async () => {};
      if (fsHooks.handleStatSize !== null) {
        const sizeOverride = fsHooks.handleStatSize;
        const origStat = handle.stat.bind(handle);
        handle.stat = (async (...statArgs: Parameters<typeof origStat>) => {
          const info = await origStat(...statArgs);
          return Object.assign(Object.create(Object.getPrototypeOf(info)), info, {
            size: sizeOverride,
          });
        }) as typeof handle.stat;
      }
      return handle;
    }) as typeof real.open,
  };
});

import '../src/commands/logs.js';
import { dispatch } from '../src/core/router.js';
import { paperDir } from '../src/core/mode.js';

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

afterEach(async () => {
  fsHooks.statBehavior = null;
  fsHooks.handleStatSize = null;
  vi.restoreAllMocks();
  await rm(join(paperDir(), 'logs'), { recursive: true, force: true });
});

test('logs --follow handles file vanishing or shrinking between stat and open', async () => {
  const logDir = join(paperDir(), 'logs');
  await mkdir(logDir, { recursive: true });
  const filePath = join(logDir, 'runner.jsonl');
  await writeFile(
    filePath,
    JSON.stringify({
      level: 'info',
      time: '2026-01-01T00:00:00.000Z',
      requestId: 'r1',
    }) + '\n',
  );

  // Case 1: file shrinks to size 0 before handle.stat inside readAppendedLines (line 73)
  fsHooks.handleStatSize = 0;
  const sig1 = captureSignalStop();
  let statCount = 0;
  fsHooks.statBehavior = async (target, realStat) => {
    const info = await realStat(target);
    if (target === filePath) {
      statCount++;
      if (statCount === 1) {
        queueMicrotask(() => sig1.stop());
      }
    }
    return info;
  };
  try {
    const res1 = await dispatch(['logs', '--paper', '--follow']);
    expect(res1.body).toMatchObject({ ok: true, data: { lines: 0 } });
  } finally {
    sig1.restore();
    fsHooks.handleStatSize = null;
    fsHooks.statBehavior = null;
  }

  // Case 2: stat throws ENOENT after readdir (line 138)
  const sig2 = captureSignalStop();
  fsHooks.statBehavior = async (target, realStat) => {
    if (target === filePath) {
      queueMicrotask(() => sig2.stop());
      const err = new Error('gone') as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    }
    return realStat(target);
  };
  try {
    const res2 = await dispatch(['logs', '--paper', '--follow']);
    expect(res2.body).toMatchObject({ ok: true, data: { lines: 0 } });
  } finally {
    sig2.restore();
    fsHooks.statBehavior = null;
  }

  // Case 3: stat throws non-ENOENT error (line 139)
  const sig3 = captureSignalStop();
  fsHooks.statBehavior = async (target, realStat) => {
    if (target === filePath) {
      const err = new Error('denied') as NodeJS.ErrnoException;
      err.code = 'EACCES';
      throw err;
    }
    return realStat(target);
  };
  try {
    const res3 = await dispatch(['logs', '--paper', '--follow']);
    expect(res3.body).toMatchObject({ ok: false });
  } finally {
    sig3.restore();
    fsHooks.statBehavior = null;
  }
});
