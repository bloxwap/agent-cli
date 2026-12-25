import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const targets = {
  'bun-linux-x64-baseline': 'linux-x64',
  'bun-linux-arm64': 'linux-arm64',
  'bun-darwin-x64': 'darwin-x64',
  'bun-darwin-arm64': 'darwin-arm64',
};
const requested = process.argv.slice(2);
const selected = requested.length ? requested : Object.keys(targets);
for (const target of selected)
  assert.ok(target in targets, `Unsupported binary target: ${target}`);
rmSync('binaries', { recursive: true, force: true });
mkdirSync('binaries', { recursive: true });
await Promise.all(
  selected.map(async (target) => {
    const { stdout, stderr } = await execFileAsync('bun', [
      'build',
      'src/cli.ts',
      '--compile',
      '--minify',
      '--define',
      '__AGENT_CLI_EMBED_SKILL__=true',
      '--no-compile-autoload-dotenv',
      '--no-compile-autoload-bunfig',
      `--target=${target}`,
      '--outfile',
      `binaries/agent-cli-${targets[target]}`,
    ]);
    if (stdout) process.stdout.write(stdout);
    if (stderr) process.stderr.write(stderr);
  }),
);
