import { BIP39_ENGLISH_WORDS } from './bip39-english.js';
import { AgentCliError } from '../errors/index.js';

const HEX64_RE =
  /(?:^|[^0-9a-fA-F])(?:0x)?[0-9a-fA-F]{64}(?=$|[^0-9a-fA-F])/;
const WHITESPACE_RE = /\s+/;
const EDGE_NON_ALPHA_RE = /^[^a-z]+|[^a-z]+$/g;
const SECRET_KEY_RE = /private.?key|seed.?phrase|mnemonic/i;

let words: Set<string> | null = null;
function getWords() {
  return (words ??= new Set(BIP39_ENGLISH_WORDS.split(' ')));
}

export function resemblesSecret(value: string) {
  const trimmed = value.trim();
  if (HEX64_RE.test(trimmed)) return true;
  if (!WHITESPACE_RE.test(trimmed)) return false;
  const rawTokens = trimmed.split(WHITESPACE_RE);
  if (rawTokens.length < 12) return false;
  const wordSet = getWords();
  let run = 0;
  for (let i = 0; i < rawTokens.length; i++) {
    const cleaned = rawTokens[i].toLowerCase().replace(EDGE_NON_ALPHA_RE, '');
    if (cleaned.length >= 3 && cleaned.length <= 8 && wordSet.has(cleaned)) {
      if (++run >= 12) return true;
    } else {
      run = 0;
    }
  }
  return false;
}
const MAX_INPUT_DEPTH = 64;

function checkSafeInput(
  value: unknown,
  seen: WeakSet<object>,
  depth: number,
): void {
  if (typeof value === 'string') {
    if (resemblesSecret(value))
      throw new AgentCliError(
        'POLICY_REJECTED',
        'Private keys and seed phrases are forbidden as command input; use external master signing or a local EOA key reference',
      );
    return;
  }
  if (!value || typeof value !== 'object') return;
  if (depth > MAX_INPUT_DEPTH)
    throw new AgentCliError(
      'CONFIG_INVALID',
      'Input nesting exceeds maximum allowed depth',
    );
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++)
      checkSafeInput(value[i], seen, depth + 1);
  } else {
    for (const [key, field] of Object.entries(value)) {
      if (SECRET_KEY_RE.test(key))
        throw new AgentCliError(
          'POLICY_REJECTED',
          'Secret key input is forbidden',
        );
      checkSafeInput(field, seen, depth + 1);
    }
  }
}

export function assertSafeInput(value: unknown): void {
  checkSafeInput(value, new WeakSet<object>(), 0);
}
