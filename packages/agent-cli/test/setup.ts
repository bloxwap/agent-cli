import { afterAll, beforeAll, vi } from 'vitest';
import { mkdir, rm } from 'node:fs/promises';
import { recordRealFetch, unmockedFetch } from './test-helpers.js';
const testHome = await vi.hoisted(async () => {
  const [{ existsSync, mkdtempSync }, { join }] = await Promise.all([
    import('node:fs'),
    import('node:path'),
  ]);
  const runnerTemp = process.env.RUNNER_TEMP;
  const root =
    process.platform === 'win32'
      ? runnerTemp || process.env.TEMP || process.env.TMP || '.'
      : runnerTemp && runnerTemp.length <= 40 && existsSync(runnerTemp)
        ? runnerTemp
        : '/tmp';
  // Keep testHome short so nested Unix domain sockets stay well below macOS's 104-byte sun_path limit.
  return mkdtempSync(join(root, 'bw-'));
});
vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  homedir: () => testHome,
}));
beforeAll(async () => {
  await mkdir(testHome, { recursive: true, mode: 0o700 });
});
afterAll(async () => {
  await rm(testHome, { recursive: true, force: true });
});
// Explicit service fixtures may replace this stub; accidental unit-test network fails.
recordRealFetch(globalThis.fetch);
vi.stubGlobal('fetch', unmockedFetch);
