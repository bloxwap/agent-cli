import { expect, test } from 'vitest';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Runner } from '../src/runner/lifecycle.js';
import { rpcAuth, rpcServer, rpcCall, socketPath } from '../src/runner/rpc.js';
import { migrate } from '../src/core/config.js';
test('private RPC framing, multi-client serialization and normalized errors', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bloxwap-rpc-'));
  const runner = new Runner(migrate({}), dir);
  const auth = rpcAuth(runner);
  try {
    await rpcServer(runner, { pretty: false }, async (name, input) => ({
      name,
      input,
    }));
    const path = socketPath(dir, runner.ipcSecret);
    if (process.platform !== 'win32')
      expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(
      await Promise.all([
        rpcCall('status.get', {}, path, 15_000, auth),
        rpcCall('balance', {}, path, 15_000, auth),
      ]),
    ).toEqual([
      { name: 'status', input: {} },
      { name: 'balance', input: {} },
    ]);
    await expect(
      rpcCall('withdraw', {}, path, 15_000, auth),
    ).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
    });
  } finally {
    await runner.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});
test('RPC refuses a client targeting another network', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bloxwap-rpc-network-'));
  const runner = new Runner(migrate({ network: 'testnet' }), dir);
  try {
    await rpcServer(runner, { pretty: false }, async () => ({ ok: true }));
    await expect(
      rpcCall(
        'order',
        { __context: { network: 'mainnet' } },
        socketPath(dir, runner.ipcSecret),
        15_000,
        rpcAuth(runner),
      ),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
  } finally {
    await runner.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});
