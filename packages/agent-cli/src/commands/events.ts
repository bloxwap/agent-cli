import { z } from 'zod';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { register } from '../core/router.js';
import { executionScope } from '../core/operations.js';
import { commandConfig } from './read.js';
import { stateDir } from '../core/config.js';
import {
  readEvents,
  followEvents,
  eventTypes,
  type EventType,
} from '../runner/events.js';
import { paperDir } from '../core/mode.js';
register('events', {
  description: 'Replay or follow JSON-line runner events',
  schema: z.object({
    limit: z.number().int().min(1).max(1000).default(200),
    allScopes: z.boolean().default(false),
    follow: z.boolean().default(false),
    since: z.number().int().nonnegative().default(0),
    types: z.array(z.enum(eventTypes)).default([]),
  }),
  execute: async (input, context) => {
    const config = await commandConfig(context);
    const paper = config.mode === 'paper';
    const scope = input.allScopes ? undefined : await executionScope(config);
    const path = paper
      ? join(paperDir(), 'events.jsonl')
      : join(stateDir(), 'events.jsonl');
    if (!input.follow)
      return readEvents(
        path,
        input.since as number,
        input.types as EventType[],
        input.limit as number,
        scope,
      );
    context.streaming = true;
    const abort = new AbortController();
    const stop = () => abort.abort();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    let cachedPaperScope = scope;
    let cachedStateFingerprint: string | undefined;
    const paperStatePath = join(paperDir(), 'state.json');
    const paperScope = async () => {
      const fp = await stat(paperStatePath, { bigint: true })
        .then((s) => `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`)
        .catch(() => 'missing');
      if (cachedPaperScope && fp === cachedStateFingerprint)
        return cachedPaperScope;
      cachedPaperScope = await executionScope(config);
      cachedStateFingerprint = fp;
      return cachedPaperScope;
    };
    try {
      await followEvents({
        path,
        scope: paper && !input.allScopes ? paperScope : scope,
        since: input.since as number,
        types: input.types as EventType[],
        signal: abort.signal,
        write: (event) => process.stdout.write(JSON.stringify(event) + '\n'),
      });
    } finally {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
    }
    return null;
  },
});
