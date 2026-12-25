import { createHash } from 'node:crypto';
import { expect, test } from 'vitest';
import { BIP39_ENGLISH_WORDS } from '../src/wallet/bip39-english.js';
import { assertSafeInput } from '../src/wallet/safety.js';
import { dispatch } from '../src/core/router.js';
import { redact } from '../src/core/logger.js';

test('inlined BIP-39 English wordlist matches canonical 2048-word SHA-256', () => {
  const words = BIP39_ENGLISH_WORDS.split(' ');
  expect(words).toHaveLength(2048);
  expect(
    createHash('sha256')
      .update(words.join('\n') + '\n')
      .digest('hex'),
  ).toBe('2f5eed53a4727b4bf8880d8f3f199efc90e58503646d9ff8eff3a2ed3b24dbda');
});
test('secret detector covers keys, seeds and nested ignored fields', () => {
  for (const value of [
    'ab'.repeat(32),
    '0x' + '12'.repeat(32),
    'abandon '.repeat(11) + 'about',
    { ignored: { seedPhrase: 'secret' } },
    ['abandon '.repeat(12).trim()],
  ])
    expect(() => assertSafeInput(value)).toThrow();
  assertSafeInput({
    signature: '0x' + '12'.repeat(65),
    address: '0x' + 'a'.repeat(40),
  });
});
test('environment secrets are scrubbed from arbitrary messages', async () => {
  const previousToken = process.env.BLOXWAP_SECRET_TOKEN;
  process.env.BLOXWAP_SECRET_TOKEN = 'sensitive-value';
  try {
    expect(redact('failure: sensitive-value')).toBe('failure: [REDACTED]');
    expect(
      (
        await dispatch([
          'config',
          '--json',
          JSON.stringify({ privateKey: 'ab'.repeat(32) }),
        ])
      ).body,
    ).toMatchObject({ ok: false });
  } finally {
    if (previousToken === undefined) delete process.env.BLOXWAP_SECRET_TOKEN;
    else process.env.BLOXWAP_SECRET_TOKEN = previousToken;
  }
});
test('secrets embedded in free-form intent text are also refused', () => {
  expect(() =>
    assertSafeInput('key: 0x' + '12'.repeat(32) + ' please use it'),
  ).toThrow();
  expect(() =>
    assertSafeInput('recovery words: ' + 'abandon '.repeat(11) + 'about'),
  ).toThrow();
  assertSafeInput('signature: 0x' + '12'.repeat(65));
});
