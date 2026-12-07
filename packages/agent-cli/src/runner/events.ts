import { parseUsdc } from '../funding/amounts.js';
import { auditFill } from '../core/audit.js';
import { stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { currentRequestContext } from '../core/request-context.js';
import { join } from 'node:path';
import { z } from 'zod';
import { stateDir } from '../core/config.js';
import { paperDir } from '../core/mode.js';
import { redact } from '../core/logger.js';
import { withFileLock } from '../core/lock.js';
import {
  repairTornTail,
  appendJournal,
  appendOnce,
  journalTail,
} from '../core/journal.js';
export const eventTypes = [
  'fill',
  'order_update',
  'position_change',
  'deposit',
  'error',
  'agent_expiry_warning',
  'runner_state',
  'journal_repaired',
] as const;
export type EventType = (typeof eventTypes)[number];
export const eventSchema = z.object({
  seq: z.number().int().positive(),
  eventId: z.string().optional(),
  scope: z.string().optional(),
  timestamp: z.string().datetime(),
  type: z.enum(eventTypes),
  data: z.unknown(),
  mode: z.enum(['live', 'paper']).default('live'),
  paper: z.boolean().default(false),
});
export type RunnerEvent = z.infer<typeof eventSchema>;
async function readEventsFrom(
  path: string,
  since: number,
  types: EventType[],
  limit: number,
  scope: string | undefined,
  startOffset: number,
): Promise<{ events: RunnerEvent[]; nextOffset: number; size: number }> {
  return withFileLock(path + '.lock', async () => {
    const repaired = await repairTornTail(path);
    let size: number;
    try {
      size = (await stat(path)).size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        return { events: [], nextOffset: 0, size: 0 };
      throw error;
    }
    const start =
      startOffset > 0 && !repaired.repaired && startOffset <= size
        ? startOffset
        : 0;
    if (start >= size) return { events: [], nextOffset: size, size };
    const typeSet = types.length ? new Set(types) : null;
    const input = createReadStream(path, { encoding: 'utf8', start });
    const lines = createInterface({ input, crlfDelay: Infinity });
    const result: RunnerEvent[] = [];
    let bytes = 0;
    let offset = start;
    try {
      for await (const line of lines) {
        const lineBytes = Buffer.byteLength(line) + 1;
        if (!line) {
          offset += lineBytes;
          continue;
        }
        const event = eventSchema.parse(JSON.parse(line));
        if (
          event.seq <= since ||
          (typeSet && !typeSet.has(event.type)) ||
          (scope && event.scope !== scope)
        ) {
          offset += lineBytes;
          continue;
        }
        const sizeBytes = lineBytes - 1;
        if (
          Number.isFinite(limit) &&
          result.length &&
          bytes + sizeBytes > 512_000
        )
          break;
        result.push(event);
        bytes += sizeBytes;
        offset += lineBytes;
        if (result.length >= limit) break;
      }
    } finally {
      lines.close();
      input.destroy();
    }
    return { events: result, nextOffset: Math.min(offset, size), size };
  });
}

export async function readEvents(
  path = join(stateDir(), 'events.jsonl'),
  since = 0,
  types: EventType[] = [],
  limit = Number.POSITIVE_INFINITY,
  scope?: string,
): Promise<RunnerEvent[]> {
  return (await readEventsFrom(path, since, types, limit, scope, 0)).events;
}
export class EventStore {
  private pending = new Set<Promise<unknown>>();
  constructor(
    readonly path = join(stateDir(), 'events.jsonl'),
    readonly paper = false,
  ) {}
  append(type: EventType, data: unknown, metadata?: { scope: string }) {
    const operation = (async () => {
      const payload = type === 'fill' ? normalizeFillAmounts(data) : data;
      const obj =
        payload && typeof payload === 'object'
          ? (payload as Record<string, unknown>)
          : {};
      const scope =
        typeof obj.scope === 'string'
          ? obj.scope
          : (metadata?.scope ?? currentRequestContext()?.scope);
      const explicitId =
        typeof obj.eventId === 'string'
          ? obj.eventId
          : scope && type === 'fill' && obj.tid !== undefined
            ? `${scope}:fill:${obj.tid}`
            : undefined;
      const eventId = explicitId ?? randomUUID();
      // The producer retries with the same eventId until both journals commit.
      if (type === 'fill')
        await auditFill(
          { ...obj, scope, eventId },
          this.paper ? 'paper' : 'live',
        );
      return withFileLock(this.path + '.lock', async () => {
        const repaired = await repairTornTail(this.path);
        let knownTail: string | undefined = repaired.tail;
        const makeRecord = async (
          eventType: EventType,
          value: unknown,
          id: string,
        ) => {
          const tailText =
            knownTail !== undefined
              ? knownTail
              : (await journalTail(this.path)).tail;
          const previous = tailText
            ? eventSchema.parse(JSON.parse(tailText)).seq
            : 0;
          knownTail = undefined;
          return eventSchema.parse({
            seq: previous + 1,
            timestamp: new Date().toISOString(),
            type: eventType,
            data: redact(value),
            scope,
            eventId: id,
            mode: this.paper ? 'paper' : 'live',
            paper: this.paper,
          });
        };
        const write = async (
          eventType: EventType,
          value: unknown,
          id: string,
          idempotent: boolean,
        ) => {
          if (idempotent) {
            return eventSchema.parse(
              await appendOnce(
                this.path,
                id,
                () => makeRecord(eventType, value, id),
                { skipRepair: true },
              ),
            );
          }
          const record = await makeRecord(eventType, value, id);
          await appendJournal(this.path, record);
          return record;
        };
        if (repaired.repaired)
          await write(
            'journal_repaired',
            { quarantine: repaired.quarantine ?? null },
            randomUUID(),
            false,
          );
        return write(type, payload, eventId, explicitId !== undefined);
      });
    })();
    this.pending.add(operation);
    void operation
      .finally(() => this.pending.delete(operation))
      .catch(() => {});
    return operation;
  }
  async flush() {
    await Promise.all([...this.pending]);
  }
}
export async function followEvents(options: {
  path?: string;
  since?: number;
  types?: EventType[];
  signal?: AbortSignal;
  write: (event: RunnerEvent) => void;
  interval?: number;
  scope?: string | (() => Promise<string>);
}) {
  const path = options.path ?? join(stateDir(), 'events.jsonl');
  const types = options.types ?? [];
  let since = options.since ?? 0;
  let lastIno: number | undefined;
  let lastSize = -1;
  let offset = 0;
  let lastScope: string | undefined;
  while (!options.signal?.aborted) {
    const scope =
      typeof options.scope === 'function'
        ? await options.scope()
        : options.scope;
    let info: { ino: number; size: number } | null = null;
    try {
      info = await stat(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (info) {
      const sameFile = info.ino === lastIno;
      const unchanged =
        sameFile &&
        info.size === lastSize &&
        offset >= info.size &&
        scope === lastScope;
      if (!unchanged) {
        const startOffset =
          sameFile && info.size >= offset && scope === lastScope ? offset : 0;
        const { events: batch, nextOffset, size } = await readEventsFrom(
          path,
          since,
          types,
          1000,
          scope,
          startOffset,
        );
        for (const event of batch) {
          options.write(event);
          since = event.seq;
        }
        lastIno = info.ino;
        lastSize = size;
        offset = nextOffset;
        lastScope = scope;
      }
    }
    if (options.signal?.aborted) break;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, options.interval ?? 250);
      function done() {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', done);
        resolve();
      }
      options.signal?.addEventListener('abort', done, { once: true });
    });
  }
}
export const events = new EventStore();
export const paperEvents = new EventStore(
  join(paperDir(), 'events.jsonl'),
  true,
);

function normalizeFillAmounts(data: unknown) {
  if (!data || typeof data !== 'object') return data;
  const fill = data as Record<string, unknown>;
  if (typeof fill.fee !== 'string') return fill;
  const units = fill.fee.startsWith('-')
    ? -parseUsdc(fill.fee.slice(1), 18) / 10n ** 10n
    : parseUsdc(fill.fee, 18) / 10n ** 10n;
  return { ...fill, feeUnits: units.toString() };
}
