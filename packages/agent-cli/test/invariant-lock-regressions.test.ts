import { vi, test, expect } from 'vitest';
const interception = vi.hoisted(() => ({
  path: '',
  pending: false,
  read: () => {},
  release: Promise.resolve(),
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...fs,
    readFile: async (...args: Parameters<typeof fs.readFile>) => {
      const value = await fs.readFile(...args);
      if (String(args[0]) === interception.path && interception.pending) {
        interception.pending = false;
        interception.read();
        await interception.release;
      }
      return value;
    },
  };
});
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuditStore } from '../src/core/audit.js';
import { migrate, stateDir } from '../src/core/config.js';
import { withFileLock } from '../src/core/lock.js';
import { nextNonce } from '../src/core/nonce.js';
import { PaperStore } from '../src/paper/store.js';
import { EventStore } from '../src/runner/events.js';
import {
  Runner,
  runningInfo,
  STARTUP_TIMEOUT_MS,
} from '../src/runner/lifecycle.js';

test('stale recovery cannot overlap a newer contender even if the old read pauses', async () => {
  const path = join(stateDir(), 'recovery.lock');
  await mkdir(stateDir(), { recursive: true });
  await writeFile(
    path,
    JSON.stringify({ pid: 1073741824, createdAt: 1, token: 'dead' }),
  );
  let releaseRead!: () => void;
  let sawRead!: () => void;
  interception.path = path;
  interception.pending = true;
  interception.release = new Promise<void>(
    (resolve) => (releaseRead = resolve),
  );
  const read = new Promise<void>((resolve) => (sawRead = resolve));
  interception.read = sawRead;
  let active = 0,
    maximum = 0,
    secondEntered = false;
  const critical = async () => {
    active++;
    maximum = Math.max(maximum, active);
    await new Promise((resolve) => setTimeout(resolve, 20));
    active--;
  };
  const first = withFileLock(path, critical);
  await read;
  const second = withFileLock(path, async () => {
    secondEntered = true;
    await critical();
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(secondEntered).toBe(false);
  } finally {
    releaseRead();
    await Promise.all([first, second]);
  }
  expect(maximum).toBe(1);
});

test('simultaneous contenders serialize and an old live holder is never evicted', async () => {
  const path = join(stateDir(), 'contenders.lock');
  let active = 0,
    maximum = 0;
  await Promise.all(
    Array.from({ length: 12 }, () =>
      withFileLock(path, async () => {
        active++;
        maximum = Math.max(maximum, active);
        await new Promise((resolve) => setTimeout(resolve, 3));
        active--;
      }),
    ),
  );
  expect(maximum).toBe(1);
  // Keep createdAt >= this process's real start time so Linux /proc/<pid>/stat
  // PID-reuse detection recognizes a live holder, then advance Date.now() so
  // the lock is far older than staleMs / LOCK_STALE_MS.
  const realDateNow = Date.now.bind(Date);
  await writeFile(
    path,
    JSON.stringify({
      pid: process.pid,
      createdAt: realDateNow(),
      token: 'live',
    }),
  );
  const nowSpy = vi
    .spyOn(Date, 'now')
    .mockImplementation(() => realDateNow() + 1_000_000);
  try {
    await expect(
      withFileLock(path, async () => {}, { staleMs: 25 }),
    ).rejects.toMatchObject({ code: 'INTERNAL' });
  } finally {
    nowSpy.mockRestore();
  }
});

test('stale locks from dead processes are recovered', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bloxwap-locks-'));
  const pid = 2147483647;
  const record = JSON.stringify({
    pid,
    createdAt: Date.now() - 10_000,
    token: 'stale',
  });
  try {
    const signer = '0x' + 'aa'.repeat(20);
    await writeFile(join(dir, `${signer}.json.lock`), record);
    expect(await nextNonce(signer, dir)).toBeGreaterThan(0);
    const auditPath = join(dir, 'audit.jsonl');
    await writeFile(auditPath + '.lock', record);
    await expect(
      new AuditStore(auditPath).append(
        'decision',
        { allowed: true },
        { intentId: 'lock' },
      ),
    ).resolves.toMatchObject({ stage: 'decision' });
    const eventsPath = join(dir, 'events.jsonl');
    await writeFile(eventsPath + '.lock', record);
    await expect(
      new EventStore(eventsPath).append('error', { ok: false }),
    ).resolves.toMatchObject({
      type: 'error',
    });
    const paper = new PaperStore(join(dir, 'paper'));
    await mkdir(paper.directory, { recursive: true });
    await writeFile(paper.statePath + '.lock', record);
    await expect(paper.reset(10)).resolves.toBeUndefined();
    await writeFile(join(dir, 'busy.lock'), record);
    await expect(
      withFileLock(join(dir, 'busy.lock'), async () => 'ok'),
    ).resolves.toBe('ok');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('runner liveness follows the socket token and stale startup locks are cleared', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bloxwap-pid-'));
  const pidPath = join(dir, 'runner.pid');
  try {
    await writeFile(
      pidPath,
      JSON.stringify({
        pid: process.pid,
        startedAt: Date.now(),
        network: 'testnet',
        ready: true,
        token: 'not-this-process',
      }),
    );
    expect(await runningInfo(pidPath)).toMatchObject({
      ready: false,
      status: 'unresponsive',
    });
    const dead = 2147483647;
    await writeFile(pidPath, JSON.stringify({ pid: dead }));
    await writeFile(
      pidPath + '.startup',
      JSON.stringify({
        pid: dead,
        createdAt: Date.now() - STARTUP_TIMEOUT_MS - 1,
        token: 'old',
      }),
    );
    const runner = new Runner(migrate({}), dir);
    await expect(
      runner.start(async () => ({ address: '0x' + '11'.repeat(20) }) as never),
    ).resolves.toMatchObject({ existing: false, pid: process.pid });
    await runner.shutdown();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
