import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export function releaseArtifact(directory) {
  const root = resolve(directory);
  const tarballs = readdirSync(root).filter((file) => file.endsWith('.tgz'));
  assert.equal(tarballs.length, 1, 'Expected exactly one published tarball');
  const tarball = join(root, tarballs[0]);
  const integrity = `sha512-${createHash('sha512').update(readFileSync(tarball)).digest('base64')}`;
  const manifest = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  );
  return { tarball, integrity, spec: `${manifest.name}@${manifest.version}` };
}

export function readRegistryDist(spec, run = execFileSync, options = {}) {
  let output;
  const cacheDir =
    options.freshCache === true
      ? mkdtempSync(join(tmpdir(), 'bloxwap-npm-view-'))
      : undefined;
  try {
    output = run('npm', ['view', spec, 'dist', '--json', '--prefer-online'], {
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: 30_000,
      ...(cacheDir
        ? { env: { ...process.env, npm_config_cache: cacheDir } }
        : {}),
    });
  } catch (error) {
    // Only an explicit registry 404 means unpublished. Authentication/network errors stop release.
    let response;
    try {
      response = JSON.parse(String(error.stdout));
    } catch {
      throw error;
    }
    if (response?.error?.code === 'E404') return undefined;
    throw error;
  } finally {
    if (cacheDir) rmSync(cacheDir, { recursive: true, force: true });
  }
  const trimmed = String(output ?? '').trim();
  if (!trimmed) return undefined;
  return JSON.parse(trimmed);
}

export function npmPublishArgs(tarball) {
  return [
    'publish',
    tarball,
    '--access',
    'public',
    '--ignore-scripts',
    '--provenance',
  ];
}

export function verifyPublication(dist, integrity) {
  assert.equal(
    dist?.integrity,
    integrity,
    'Published tarball differs from tested release artifact',
  );
}

export async function waitForPublication(
  spec,
  integrity,
  {
    attempts = 18,
    delayMs = 10_000,
    readDist = () => readRegistryDist(spec, execFileSync, { freshCache: true }),
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log = (message) => console.log(message),
  } = {},
) {
  let failure;
  for (let attempt = 0; attempt < attempts; attempt++) {
    let dist;
    try {
      dist = readDist();
    } catch (error) {
      failure = error;
      if (attempt + 1 < attempts) {
        log(
          `Retry ${attempt + 1}/${attempts} waiting for ${spec} registry lookup: ${error?.message ?? error}`,
        );
        await sleep(delayMs);
      }
      continue;
    }
    if (dist !== undefined) {
      // Registry returned a concrete dist object: verify immediately and fail fast on mismatch.
      verifyPublication(dist, integrity);
      return dist;
    }
    try {
      verifyPublication(dist, integrity);
    } catch (error) {
      failure = error;
    }
    if (attempt + 1 < attempts) {
      log(
        `Waiting for ${spec} npm registry propagation (${attempt + 1}/${attempts})...`,
      );
      await sleep(delayMs);
    }
  }
  throw failure;
}
