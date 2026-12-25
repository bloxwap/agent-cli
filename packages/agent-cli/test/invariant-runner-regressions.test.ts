import { test, expect, vi } from 'vitest';
import { Socket } from 'node:net';
import { join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { stateDir, migrate } from '../src/core/config.js';
import { Runner, runningInfo } from '../src/runner/lifecycle.js';
import {
  commandRequestMac,
  rpcAuth,
  rpcServer,
  rpcCall,
  socketPath,
} from '../src/runner/rpc.js';
import { HttpRequestError } from '@bloxwap/hyperliquid';
import { asUnknownMutation } from '../src/core/trading.js';
import { Subscriptions } from '../src/runner/subscriptions.js';
import { EventStore } from '../src/runner/events.js';
import '../src/commands/read.js';

test('a busy runner answers ping independently of queued work', async () => {
  const dir = join(stateDir(), 'busy');
  await mkdir(dir, { recursive: true });
  const runner = new Runner(migrate({}), dir);
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>((r) => (entered = r));
  const block = new Promise<void>((r) => (release = r));
  await rpcServer(runner, { pretty: false }, async () => {
    entered();
    await block;
    return {};
  });
  await runner.markReady();
  const busy = rpcCall(
    'status',
    {},
    socketPath(dir, runner.ipcSecret),
    15_000,
    rpcAuth(runner),
  );
  try {
    await Promise.race([
      started,
      busy.then(() => {
        throw new Error('returned early');
      }),
    ]);
    expect(await runningInfo(join(dir, 'runner.pid'))).toMatchObject({
      ready: true,
      token: runner.info.token,
    });
    release();
    await busy;
  } finally {
    release();
    await busy.catch(() => {});
    await runner.shutdown();
  }
});

test('a disconnected RPC caller does not cancel an already accepted command', async () => {
  const dir = join(stateDir(), 'late');
  await mkdir(dir, { recursive: true });
  const runner = new Runner(migrate({}), dir);
  let entered!: () => void;
  let release!: () => void;
  let finished!: () => void;
  const started = new Promise<void>((r) => (entered = r));
  const block = new Promise<void>((r) => (release = r));
  const completed = new Promise<void>((r) => (finished = r));
  let mutated = false;
  await rpcServer(runner, { pretty: false }, async () => {
    entered();
    await block;
    mutated = true;
    finished();
    return {};
  });
  const origSetTimeout = Socket.prototype.setTimeout;
  let triggerTimeout: (() => void) | undefined;
  const timeoutSpy = vi
    .spyOn(Socket.prototype, 'setTimeout')
    .mockImplementation(function (
      this: Socket,
      ms: number,
      cb?: () => void,
    ) {
      if (ms === 5_000 && cb) triggerTimeout = cb;
      return origSetTimeout.call(this, ms, cb);
    });
  try {
    const call = rpcCall(
      'order',
      {},
      socketPath(dir, runner.ipcSecret),
      5_000,
      rpcAuth(runner),
    );
    const callRejected = expect(call).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
    });
    await Promise.race([
      started,
      call.then(() => {
        throw new Error('returned early');
      }),
    ]);
    triggerTimeout!();
    await callRejected;
    expect(mutated).toBe(false);
    release();
    await completed;
    expect(mutated).toBe(true);
  } finally {
    timeoutSpy.mockRestore();
    release();
    await runner.shutdown();
  }
});

test('actual SDK timeouts retain unknown mutation outcomes', () => {
  const result = asUnknownMutation(
    new HttpRequestError({ detail: 'Request timed out after 10000 ms' }),
    '0x' + 'ab'.repeat(16),
  );
  expect(result.code).toBe('NETWORK_ERROR');
  expect(result.details).toMatchObject({ outcome: 'unknown' });
  expect(result.retryable).toBe(false);
});

test('fill deduplication separates networks and accounts', async () => {
  const dir = join(stateDir(), 'identity');
  await mkdir(dir, { recursive: true });
  const events = new EventStore(join(dir, 'events.jsonl'));
  await events.append('fill', {
    tid: 77,
    time: Date.now(),
    account: 'old-account',
    network: 'testnet',
  });
  const emitted: unknown[] = [];
  const subs = new Subscriptions(
    new Runner(
      migrate({ network: 'mainnet', masterAddress: '0x' + '34'.repeat(20) }),
      dir,
    ),
    {
      subscribe: async () => ({ unsubscribe: async () => {} }),
      onState: () => {},
      close: async () => {},
      gap: async () => [],
    },
    async (_type, payload) => {
      emitted.push(payload);
    },
  );
  await subs.fill({
    tid: 77,
    time: Date.now(),
    account: 'new-account',
    network: 'mainnet',
  });
  expect(emitted).toHaveLength(1);
});

test('RPC bounds queued work and remains responsive to health checks', async () => {
  const { createConnection } = await import('node:net');
  const dir = join(stateDir(), 'bounded');
  await mkdir(dir, { recursive: true });
  const runner = new Runner(migrate({}), dir);
  let release!: () => void,
    entered!: () => void,
    firstDone!: () => void,
    executed = 0;
  const block = new Promise<void>((r) => (release = r)),
    started = new Promise<void>((r) => (entered = r)),
    firstCompleted = new Promise<void>((r) => (firstDone = r));
  await rpcServer(runner, { pretty: false }, async (name) => {
    if (name === 'balance') return {};
    executed++;
    entered();
    await block;
    if (executed === 1) firstDone();
    return {};
  });
  const socket = createConnection(socketPath(dir, runner.ipcSecret));
  const signedStatus = (id: number) => {
    const nonce = `nonce-${String(id).padStart(16, '0')}`;
    return JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'status',
      params: {
        __auth: {
          nonce,
          mac: commandRequestMac(runner.ipcSecret, nonce, 'status'),
        },
      },
    });
  };
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => {
        socket.off('error', reject);
        socket.on('error', () => {});
        resolve();
      });
      socket.once('error', reject);
    });
    socket.write(signedStatus(0) + '\n');
    await started;
    const socketClosed = new Promise<void>((r) => socket.once('close', r));
    socket.write(
      Array.from({ length: 200 }, (_, i) => signedStatus(i + 1) + '\n').join(
        '',
      ),
    );
    await socketClosed;
    expect(
      await rpcCall(
        'runner.ping',
        {},
        socketPath(dir, runner.ipcSecret),
        15_000,
        rpcAuth(runner),
      ),
    ).toMatchObject({
      pid: runner.info.pid,
    });
    release();
    await firstCompleted;
    // Allow request 0's `.finally()` to decrement `queued` below MAX_QUEUED_REQUESTS before fencing.
    await new Promise<void>((r) => setImmediate(r));
    await rpcCall(
      'balance',
      {},
      socketPath(dir, runner.ipcSecret),
      15_000,
      rpcAuth(runner),
    );
    expect(executed).toBeGreaterThan(1);
    expect(executed).toBeLessThanOrEqual(64);
  } finally {
    release();
    socket.destroy();
    await runner.shutdown();
  }
});

test('oversized successful mutations return a durable receipt rather than losing acceptance', async () => {
  const { readFile } = await import('node:fs/promises');
  const dir = join(stateDir(), 'large-result');
  await mkdir(dir, { recursive: true });
  const runner = new Runner(migrate({}), dir);
  const result = { value: 'x'.repeat(1_100_000) };
  await rpcServer(runner, { pretty: false }, async () => result);
  try {
    const receipt = (await rpcCall(
      'cancel',
      {},
      socketPath(dir, runner.ipcSecret),
      15_000,
      rpcAuth(runner),
    )) as {
      outcome: string;
      resultPath: string;
    };
    expect(receipt.outcome).toBe('accepted');
    expect(JSON.parse(await readFile(receipt.resultPath, 'utf8'))).toEqual(
      result,
    );
  } finally {
    await runner.shutdown();
  }
});
