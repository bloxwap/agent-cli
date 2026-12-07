import { afterEach, describe, expect, test, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server, Socket } from 'node:net';

class MockSocket extends EventEmitter {
  destroyed = false;
  writableLength = 0;
  timeoutCb?: () => void;
  written: string[] = [];
  writeImpl?: (chunk: string) => boolean;

  setEncoding() {
    return this;
  }
  setTimeout(_ms: number, cb: () => void) {
    this.timeoutCb = cb;
    return this;
  }
  write(chunk: string) {
    if (this.writeImpl) return this.writeImpl(chunk);
    this.written.push(chunk);
    return true;
  }
  destroy() {
    this.destroyed = true;
    this.emit('close');
    return this;
  }
}

class MockServer extends EventEmitter {
  connectionHandler?: (socket: Socket) => void;
  listen(_path: string, cb?: () => void) {
    cb?.();
    return this;
  }
  close(cb?: () => void) {
    cb?.();
    return this;
  }
}

const hooks = vi.hoisted(() => ({
  useFakeServer: false,
  lastServer: null as MockServer | null,
  failStatPath: null as string | null,
}));

vi.mock('node:net', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:net')>();
  return {
    ...actual,
    createServer: (handler?: (socket: Socket) => void) => {
      if (!hooks.useFakeServer) return actual.createServer(handler);
      const server = new MockServer();
      server.connectionHandler = handler;
      hooks.lastServer = server;
      return server as unknown as Server;
    },
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    chmod: async (
      ...args: Parameters<typeof actual.chmod>
    ): ReturnType<typeof actual.chmod> => {
      if (hooks.useFakeServer) return;
      return actual.chmod(...args);
    },
    stat: async (
      ...args: Parameters<typeof actual.stat>
    ): ReturnType<typeof actual.stat> => {
      if (hooks.failStatPath && String(args[0]) === hooks.failStatPath) {
        hooks.failStatPath = null;
        const err = new Error('simulated EIO') as NodeJS.ErrnoException;
        err.code = 'EIO';
        throw err;
      }
      return actual.stat(...args);
    },
  };
});

import { MAX_RPC_BYTES, rpcServer } from '../src/runner/rpc.js';
import { readEvents } from '../src/runner/events.js';
import { Runner } from '../src/runner/lifecycle.js';
import { migrate } from '../src/core/config.js';

const tempDirs: string[] = [];

afterEach(async () => {
  hooks.useFakeServer = false;
  hooks.lastServer = null;
  hooks.failStatPath = null;
  vi.restoreAllMocks();
  while (tempDirs.length) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('runner/rpc and runner/events low-level mock edge cases', () => {
  test('rpcServer skips POSIX socket cleanup/chmod on win32', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bloxwap-rpc-win32-'));
    tempDirs.push(dir);
    hooks.useFakeServer = true;
    const desc = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', {
      value: 'win32',
      configurable: true,
    });
    const runner = new Runner(migrate({}), dir);
    try {
      await rpcServer(runner, { pretty: false }, async () => ({ ok: true }));
      await runner.shutdown();
    } finally {
      if (desc) Object.defineProperty(process, 'platform', desc);
    }
  });

  test('rpcServer covers socket timeout, writableLength backpressure, queued ping fallback, and write failure logging', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bloxwap-rpc-sockmock-'));
    tempDirs.push(dir);
    hooks.useFakeServer = true;
    const runner = new Runner(migrate({}), dir);
    const logSpy = vi.spyOn(runner.logger, 'log');
    let rejectPending: ((err: Error) => void) | undefined;
    let shouldBlockAndFail = false;
    await rpcServer(runner, { pretty: false }, async () => {
      if (shouldBlockAndFail) {
        shouldBlockAndFail = false;
        await new Promise<void>((_res, rej) => (rejectPending = rej));
      }
      return { ok: true };
    });
    const onConn = hooks.lastServer!.connectionHandler!;

    try {
      // 1. Socket timeout destroys socket
      const timeoutSock = new MockSocket();
      onConn(timeoutSock as unknown as Socket);
      timeoutSock.timeoutCb?.();
      expect(timeoutSock.destroyed).toBe(true);

      // 2. writableLength > MAX_RPC_BYTES destroys socket
      const backpressureSock = new MockSocket();
      onConn(backpressureSock as unknown as Socket);
      backpressureSock.writableLength = MAX_RPC_BYTES + 1;
      backpressureSock.emit('data', '{"jsonrpc":"2.0","id":1,"method":"status"}\n');
      expect(backpressureSock.destroyed).toBe(true);

      // 3. Fast-path runner.ping write throws once -> queued runner.ping fallback executes and writes pong
      const pingSock = new MockSocket();
      let pingAttempts = 0;
      pingSock.writeImpl = (chunk: string) => {
        pingAttempts++;
        if (pingAttempts === 1) throw new Error('transient fast-path write error');
        pingSock.written.push(chunk);
        return true;
      };
      onConn(pingSock as unknown as Socket);
      pingSock.emit(
        'data',
        JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'runner.ping', params: {} }) + '\n',
      );
      await new Promise((r) => setTimeout(r, 20));
      expect(pingSock.written).toHaveLength(1);
      expect(JSON.parse(pingSock.written[0])).toMatchObject({
        id: 7,
        result: { token: runner.info.token, pid: runner.info.pid },
      });
      pingSock.destroy();

      // 4. Synchronous write failure in both normal and catch blocks triggers .catch RPC write failed handler
      const brokenWriteSock = new MockSocket();
      brokenWriteSock.writeImpl = () => {
        throw new Error('socket write exploded');
      };
      onConn(brokenWriteSock as unknown as Socket);
      brokenWriteSock.emit(
        'data',
        JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'status', params: {} }) + '\n',
      );
      await new Promise((r) => setTimeout(r, 20));
      expect(brokenWriteSock.destroyed).toBe(true);
      expect(logSpy).toHaveBeenCalledWith(
        'error',
        'RPC write failed',
        expect.objectContaining({
          error: expect.stringContaining('socket write exploded'),
        }),
      );

      // 5. Connection cap (>= 128 sockets) destroys excess connection immediately
      const openSockets: MockSocket[] = [];
      for (let i = 0; i < 128; i++) {
        const s = new MockSocket();
        openSockets.push(s);
        onConn(s as unknown as Socket);
      }
      const overflowSock = new MockSocket();
      onConn(overflowSock as unknown as Socket);
      expect(overflowSock.destroyed).toBe(true);
      for (const s of openSockets) s.destroy();

      // 6. Error after socket is already destroyed skips catch-block socket.write (!socket.destroyed === false)
      //    and new connection while stopping === true is destroyed immediately
      const lateErrSock = new MockSocket();
      onConn(lateErrSock as unknown as Socket);
      shouldBlockAndFail = true;
      lateErrSock.emit(
        'data',
        JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'status', params: {} }) + '\n',
      );
      await new Promise((r) => setTimeout(r, 15));
      lateErrSock.destroy();
      const shuttingDown = runner.shutdown();
      const duringStopSock = new MockSocket();
      onConn(duringStopSock as unknown as Socket);
      expect(duringStopSock.destroyed).toBe(true);
      rejectPending?.(new Error('late boom'));
      await shuttingDown;
      expect(lateErrSock.written).toHaveLength(0);
    } finally {
      rejectPending?.(new Error('cleanup'));
      await runner.shutdown();
    }
  });

  test('readEvents rethrows non-ENOENT stat errors after tail repair', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bloxwap-ev-stat-'));
    tempDirs.push(dir);
    const path = join(dir, 'events.jsonl');
    await writeFile(path, '');
    hooks.failStatPath = path;
    await expect(readEvents(path)).rejects.toThrow('simulated EIO');
  });
});
