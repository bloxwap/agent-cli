import { expect, test } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nextNonce } from '../src/core/nonce.js';

test('persisted nonces serialize concurrent callers and restarts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bloxwap-nonce-'));
  const signer = '0x' + 'a'.repeat(40);
  try {
    const values = await Promise.all(
      Array.from({ length: 8 }, () => nextNonce(signer, dir, () => 1000)),
    );
    expect(new Set(values).size).toBe(8);
    expect(await nextNonce(signer, dir, () => 500)).toBe(1008);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
