import { expect, test, vi } from 'vitest';
import {
  npmPublishArgs,
  readRegistryDist,
  verifyPublication,
  waitForPublication,
} from '../scripts/publication.mjs';

test('only an explicit npm registry 404 or empty output is treated as an unpublished version', () => {
  const missing = vi.fn(() => {
    throw Object.assign(new Error('npm404'), {
      stdout: JSON.stringify({ error: { code: 'E404' } }),
    });
  });
  expect(readRegistryDist('@bloxwap/agent-cli@0.2.0', missing)).toBeUndefined();
  expect(missing).toHaveBeenCalledWith(
    'npm',
    ['view', '@bloxwap/agent-cli@0.2.0', 'dist', '--json', '--prefer-online'],
    expect.objectContaining({ encoding: 'utf8', stdio: 'pipe' }),
  );
  expect(readRegistryDist('@bloxwap/agent-cli@0.2.0', () => '   \n')).toBeUndefined();
  for (const code of ['E401', 'E403', 'ENOTFOUND', 'ETIMEDOUT']) {
    const fail = () => {
      throw Object.assign(new Error(code), {
        stdout: JSON.stringify({ error: { code } }),
      });
    };
    expect(() => readRegistryDist('@bloxwap/agent-cli@0.2.0', fail)).toThrow(
      code,
    );
  }
});
test('invalid registry output and subprocess failures stop publication', () => {
  expect(() => readRegistryDist('package', () => 'bad JSON')).toThrow();
  expect(() =>
    readRegistryDist('package', () => {
      throw new Error('subprocess');
    }),
  ).toThrow('subprocess');
});
test('registry distribution is parsed without changing its integrity', () => {
  const dist = {
    integrity: 'sha512-example',
    attestations: { url: 'https://registry.npmjs.org/attestations/example' },
  };
  expect(readRegistryDist('package', () => JSON.stringify(dist))).toEqual(dist);
  expect(() => verifyPublication(dist, 'sha512-example')).not.toThrow();
});
test('an existing version must match the tested archive', () => {
  expect(() =>
    verifyPublication({ integrity: 'sha512-other' }, 'sha512-example'),
  ).toThrow('differs');
  expect(() =>
    verifyPublication({ integrity: 'sha512-example' }, 'sha512-example'),
  ).not.toThrow();
  expect(() => verifyPublication(undefined, 'sha512-example')).toThrow(
    'differs',
  );
});
test('waitForPublication retries registry propagation lag and fails fast on integrity mismatch', async () => {
  let calls = 0;
  const sleeps = [];
  const dist = await waitForPublication('@bloxwap/agent-cli@0.6.2', 'sha512-ok', {
    attempts: 5,
    delayMs: 25,
    readDist: () => {
      calls++;
      return calls < 3 ? undefined : { integrity: 'sha512-ok' };
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    log: () => {},
  });
  expect(dist).toEqual({ integrity: 'sha512-ok' });
  expect(calls).toBe(3);
  expect(sleeps).toEqual([25, 25]);

  let mismatchCalls = 0;
  const mismatchSleeps = [];
  await expect(
    waitForPublication('@bloxwap/agent-cli@0.6.2', 'sha512-expected', {
      attempts: 5,
      delayMs: 25,
      readDist: () => {
        mismatchCalls++;
        return { integrity: 'sha512-tampered' };
      },
      sleep: async (ms) => {
        mismatchSleeps.push(ms);
      },
      log: () => {},
    }),
  ).rejects.toThrow('differs');
  expect(mismatchCalls).toBe(1);
  expect(mismatchSleeps).toEqual([]);
});
test('publish requests npm provenance for the tested tarball', () => {
  expect(npmPublishArgs('release.tgz')).toEqual([
    'publish',
    'release.tgz',
    '--access',
    'public',
    '--ignore-scripts',
    '--provenance',
  ]);
});
