import { z } from 'zod';
import { open, readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { register } from '../core/router.js';
import { stateDir } from '../core/config.js';
import { paperDir, resolveMode } from '../core/mode.js';
import { levels, redact, type Level } from '../core/logger.js';

const LOG_FILE_RE = /^runner.*\.jsonl$/;

interface LogFilter {
  level?: Level;
  since?: string;
  requestId?: string;
}

function parseLogLine(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function matchesLog(line: Record<string, unknown>, options: LogFilter) {
  const lineLevel =
    typeof line.level === 'string' && Object.hasOwn(levels, line.level)
      ? levels[line.level as Level]
      : undefined;
  return (
    (!options.level ||
      (lineLevel !== undefined && lineLevel >= levels[options.level])) &&
    (!options.since || String(line.time) >= options.since) &&
    (!options.requestId || line.requestId === options.requestId)
  );
}

function compareTime(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): number {
  const ta = String(a.time);
  const tb = String(b.time);
  return ta < tb ? -1 : ta > tb ? 1 : 0;
}

export async function readLogs(
  options: LogFilter & {
    directory?: string;
  } = {},
) {
  const directory = options.directory ?? join(stateDir(), 'logs');
  let files: string[];
  try {
    files = await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const contents = await Promise.all(
    files
      .filter((f) => LOG_FILE_RE.test(f))
      .map((f) => readFile(join(directory, f), 'utf8')),
  );
  const matched: Record<string, unknown>[] = [];
  for (const content of contents) {
    const rawLines = content.split('\n');
    for (let i = 0; i < rawLines.length - 1; i++) {
      const raw = rawLines[i];
      if (!raw) continue;
      const parsed = parseLogLine(raw);
      if (parsed && matchesLog(parsed, options)) matched.push(parsed);
    }
  }
  matched.sort(compareTime);
  return matched.map(redact);
}

async function readAppendedLines(
  filePath: string,
  state: { offset: number; carry: string },
): Promise<string[]> {
  const handle = await open(filePath, 'r');
  try {
    const info = await handle.stat();
    if (info.size <= state.offset) return [];
    const length = info.size - state.offset;
    const buffer = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(buffer, 0, length, state.offset);
    state.offset += bytesRead;
    const text = state.carry + buffer.subarray(0, bytesRead).toString('utf8');
    const parts = text.split('\n');
    state.carry = parts.pop()!;
    return parts;
  } finally {
    await handle.close();
  }
}

register('logs', {
  description: 'Read/follow redacted JSON-line runner logs',
  schema: z.object({
    follow: z.boolean().default(false),
    level: z.enum(['debug', 'info', 'warn', 'error']).optional(),
    since: z.string().datetime().optional(),
    requestId: z.string().optional(),
  }),
  execute: async (input, context) => {
    context.streaming = true;
    const paper = (await resolveMode(context, 'logs')) === 'paper';
    const directory = paper
      ? join(paperDir(), 'logs')
      : join(stateDir(), 'logs');
    const filter: LogFilter = {
      level: input.level as Level | undefined,
      since: input.since as string | undefined,
      requestId: input.requestId as string | undefined,
    };
    let cursor = 0;
    if (!input.follow) {
      const logs = await readLogs({ ...filter, directory });
      for (const log of logs) {
        process.stdout.write(JSON.stringify(log) + '\n');
        cursor++;
      }
      return { lines: cursor };
    }
    const abort = new AbortController();
    const stop = () => abort.abort();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    // Track per-inode byte offsets so --follow reads only newly appended lines
    // with bounded memory and survives log rotation cleanly.
    const cursors = new Map<number, { offset: number; carry: string }>();
    try {
      while (!abort.signal.aborted) {
        let files: string[] = [];
        try {
          files = (await readdir(directory)).filter((f) => LOG_FILE_RE.test(f));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        const batch: Record<string, unknown>[] = [];
        const activeInodes = new Set<number>();
        for (const name of files) {
          const filePath = join(directory, name);
          let info;
          try {
            info = await stat(filePath);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
            throw error;
          }
          activeInodes.add(info.ino);
          let entry = cursors.get(info.ino);
          if (!entry) {
            entry = { offset: 0, carry: '' };
            cursors.set(info.ino, entry);
          } else if (info.size < entry.offset) {
            entry.offset = 0;
            entry.carry = '';
          }
          if (info.size > entry.offset) {
            for (const raw of await readAppendedLines(filePath, entry)) {
              if (!raw) continue;
              const parsed = parseLogLine(raw);
              if (parsed && matchesLog(parsed, filter)) batch.push(parsed);
            }
          }
        }
        for (const ino of cursors.keys())
          if (!activeInodes.has(ino)) cursors.delete(ino);
        if (batch.length > 1) batch.sort(compareTime);
        for (const entry of batch) {
          process.stdout.write(JSON.stringify(redact(entry)) + '\n');
          cursor++;
        }
        if (!abort.signal.aborted)
          await new Promise<void>((resolve) => {
            const timer = setTimeout(done, 250);
            function done() {
              clearTimeout(timer);
              abort.signal.removeEventListener('abort', done);
              resolve();
            }
            abort.signal.addEventListener('abort', done, { once: true });
          });
      }
    } finally {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
    }
    return { lines: cursor };
  },
});
