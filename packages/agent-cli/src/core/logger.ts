import { currentRequestContext } from './request-context.js';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, stat, rename, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { stateDir } from './config.js';
export const levels = { debug: 10, info: 20, warn: 30, error: 40 };
export type Level = keyof typeof levels;
const SECRET_ENV_KEY_RE =
  /secret|token|authorization|private.?key|password|api.?key|auth.?key|app.?key/i;
const SECRET_FIELD_KEY_RE =
  /secret|signature|token|authorization|private.?key|seed|mnemonic|password|app.?key|api.?key|auth.?key/i;
const PEM_RE = /-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g;
const LONG_BASE64_RE = /[A-Za-z0-9+/]{80,}={0,2}/g;
const LONG_HEX_RE = /(?:0x)?[a-fA-F0-9]{64,}/g;
const BEARER_RE = /Bearer\s+\S+/gi;

let cachedEnvSignature = '';
let cachedSecretKeys: string[] = [];

function envSecretValues(): string[] {
  const keys = Object.keys(process.env);
  const signature = keys.join('\0');
  if (signature !== cachedEnvSignature) {
    cachedEnvSignature = signature;
    cachedSecretKeys = keys.filter((key) => SECRET_ENV_KEY_RE.test(key));
  }
  const values: string[] = [];
  for (let i = 0; i < cachedSecretKeys.length; i++) {
    const secret = process.env[cachedSecretKeys[i]];
    if (secret && secret.length >= 4) values.push(secret);
  }
  return values;
}

function redactWith(value: unknown, secrets: string[]): unknown {
  if (typeof value === 'string') {
    let safe = value;
    for (let i = 0; i < secrets.length; i++) {
      const secret = secrets[i];
      if (safe.includes(secret)) safe = safe.replaceAll(secret, '[REDACTED]');
    }
    if (safe.length >= 27) safe = safe.replace(PEM_RE, '[REDACTED]');
    if (safe.length >= 80) safe = safe.replace(LONG_BASE64_RE, '[REDACTED]');
    if (safe.length >= 64) safe = safe.replace(LONG_HEX_RE, '[REDACTED]');
    if (safe.length >= 7) safe = safe.replace(BEARER_RE, 'Bearer [REDACTED]');
    return safe;
  }
  if (Array.isArray(value))
    return value.map((item) => redactWith(item, secrets));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key in value as Record<string, unknown>) {
      if (!Object.hasOwn(value, key)) continue;
      out[key] = SECRET_FIELD_KEY_RE.test(key)
        ? '[REDACTED]'
        : redactWith((value as Record<string, unknown>)[key], secrets);
    }
    return out;
  }
  return value;
}

export function redact(value: unknown): unknown {
  if (
    value === null ||
    value === undefined ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  )
    return value;
  return redactWith(value, envSecretValues());
}
export class Logger {
  private queue: Promise<void> = Promise.resolve();
  private day = new Date().toISOString().slice(0, 10);
  readonly requestId: string;
  constructor(
    private options: {
      level?: Level;
      directory?: string;
      maxBytes?: number;
      requestId?: string;
      intentId?: string;
      stderr?: (line: string) => void;
    } = {},
  ) {
    this.requestId =
      options.requestId ?? currentRequestContext()?.requestId ?? randomUUID();
  }
  log(level: Level, message: string, fields: Record<string, unknown> = {}) {
    if (levels[level] < levels[this.options.level ?? 'info']) return;
    const line =
      JSON.stringify(
        redact({
          ...fields,
          time: new Date().toISOString(),
          level,
          message,
          requestId: this.requestId,
          intentId: this.options.intentId ?? currentRequestContext()?.intentId,
        }),
      ) + '\n';
    (this.options.stderr ?? ((line) => process.stderr.write(line)))(line);
    this.queue = this.queue.then(async () => {
      const dir = this.options.directory ?? join(stateDir(), 'logs');
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await chmod(dir, 0o700);
      const path = join(dir, 'runner.jsonl');
      const day = new Date().toISOString().slice(0, 10);
      try {
        const info = await stat(path);
        if (
          info.size + Buffer.byteLength(line) >
            (this.options.maxBytes ?? 5_000_000) ||
          day !== this.day ||
          info.mtime.toISOString().slice(0, 10) !== day
        )
          await rename(
            path,
            join(dir, `runner.${Date.now()}.${randomUUID()}.jsonl`),
          );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      this.day = day;
      await appendFile(path, line, { mode: 0o600 });
      await chmod(path, 0o600);
    });
  }
  async flush() {
    await this.queue;
  }
}
