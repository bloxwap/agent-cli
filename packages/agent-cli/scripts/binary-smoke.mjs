import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function smokeInvocation(binary, args, env = process.env) {
  const platform = env.BLOXWAP_SMOKE_DOCKER_PLATFORM;
  if (platform) {
    const image =
      env.BLOXWAP_SMOKE_DOCKER_IMAGE ||
      'debian:bookworm-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c';
    return {
      file: 'docker',
      argv: [
        'run',
        '--rm',
        '--platform',
        platform,
        '-v',
        `${binary}:/opt/agent-cli:ro`,
        image,
        '/opt/agent-cli',
        ...args,
      ],
    };
  }
  if (env.BLOXWAP_SMOKE_ROSETTA === '1') {
    return { file: 'arch', argv: ['-x86_64', binary, ...args] };
  }
  return { file: binary, argv: args };
}

function stageBinaryForColima(binary, env = process.env) {
  const root = join(
    env.HOME || homedir(),
    '.bloxwap-ci',
    `binary-${process.pid}`,
  );
  mkdirSync(root, { recursive: true });
  const staged = join(root, 'agent-cli');
  copyFileSync(binary, staged);
  chmodSync(staged, 0o755);
  return { staged, root };
}

function smokeBinary(binary, env = process.env) {
  let target = binary;
  let stagedRoot;
  let codexHome;
  if (env.BLOXWAP_SMOKE_DOCKER_PLATFORM) {
    ({ staged: target, root: stagedRoot } = stageBinaryForColima(binary, env));
  }
  try {
    const run = (args, extraEnv = {}) => {
      const { file, argv } = smokeInvocation(target, args, env);
      return JSON.parse(
        execFileSync(file, argv, {
          env: { ...env, ...extraEnv },
          input: '',
          encoding: 'utf8',
          timeout: 60_000,
        }),
      );
    };
    assert.equal(run(['--help']).ok, true);
    const order = run(['schema', 'order']);
    assert.equal(order.ok, true);
    assert.ok(order.data.input.properties.coin);
    if (!env.BLOXWAP_SMOKE_DOCKER_PLATFORM) {
      codexHome = mkdtempSync(join(tmpdir(), 'bloxwap-bin-skill-'));
      const skill = run(['skill', 'install', '--target', 'codex'], {
        CODEX_HOME: codexHome,
      });
      assert.equal(skill.ok, true);
      assert.equal(skill.data.changed, true);
      assert.ok(statSync(skill.data.path).isFile());
    }
    const where = env.BLOXWAP_SMOKE_DOCKER_PLATFORM
      ? env.BLOXWAP_SMOKE_DOCKER_PLATFORM
      : env.BLOXWAP_SMOKE_ROSETTA === '1'
        ? 'darwin/x64 (Rosetta)'
        : `${process.platform}/${process.arch}`;
    console.log(`PASS: standalone ${where} CLI help, order schema, and skill install`);
  } finally {
    if (codexHome) rmSync(codexHome, { recursive: true, force: true });
    if (stagedRoot) rmSync(stagedRoot, { recursive: true, force: true });
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  smokeBinary(
    resolve(
      process.argv[2] ?? `binaries/agent-cli-${process.platform}-${process.arch}`,
    ),
  );
}
