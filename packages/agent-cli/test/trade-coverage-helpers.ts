import { afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { commands, type Context } from '../src/core/router.js';
import { migrate, type Config } from '../src/core/config.js';
import { setActiveRunner } from '../src/runner/lifecycle.js';
import { restoreUnmockedFetch } from './test-helpers.js';

export const jsonResponse = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const tempDirs: string[] = [];
const envRestores: [string, string | undefined][] = [];

export async function makeTempDir(prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

export function setTempEnv(key: string, value: string) {
  envRestores.push([key, process.env[key]]);
  process.env[key] = value;
}

export function randomHexAddress() {
  return privateKeyToAccount(generatePrivateKey()).address;
}

export function approvedLiveConfig(
  extra: Record<string, unknown> = {},
): Config {
  return migrate({
    approved: true,
    approvedNetwork: 'testnet',
    network: 'testnet',
    masterAddress: randomHexAddress(),
    agentAddress: randomHexAddress(),
    agentExpiry: Date.now() + 86_400_000,
    ...extra,
  });
}

export async function execCommand(
  name: string,
  input: Record<string, unknown>,
  context: Context = { pretty: false },
) {
  const command = commands.get(name)!;
  const parsed = command.schema.parse(input) as Record<string, unknown>;
  return command.execute(parsed, context);
}

afterEach(async () => {
  restoreUnmockedFetch();
  setActiveRunner(undefined);
  while (envRestores.length) {
    const [key, prev] = envRestores.pop()!;
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  }
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});
