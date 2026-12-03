import { executionScope } from '../core/operations.js';
import { commandConfig } from './read.js';
import { z } from 'zod';
import { register } from '../core/router.js';
import {
  readAudit,
  verifyAudit,
  auditStoreFor,
  type AuditEntry,
} from '../core/audit.js';
register('audit', {
  description: 'Verify and query the hash-chained trading audit',
  schema: z.object({
    since: z.number().int().nonnegative().default(0),
    limit: z.number().int().min(1).max(1000).default(200),
    allScopes: z.boolean().default(false),
    intent: z.string().optional(),
    intentId: z.string().optional(),
    cloid: z.string().optional(),
  }),
  execute: async (input, context) => {
    const config = await commandConfig(context);
    const [entries, scope] = await Promise.all([
      readAudit(auditStoreFor(config.mode).path),
      input.allScopes ? Promise.resolve(undefined) : executionScope(config),
    ]);
    verifyAudit(entries);
    const since = input.since as number;
    const limit = input.limit as number;
    const intentFilter = (input.intentId ?? input.intent) as string | undefined;
    const cloidFilter = input.cloid as string | undefined;
    const result: AuditEntry[] = [];
    let bytes = 0;
    for (const entry of entries) {
      if (
        (scope && entry.scope !== scope) ||
        entry.seq <= since ||
        (intentFilter && entry.intentId !== intentFilter) ||
        (cloidFilter && entry.cloid !== cloidFilter)
      )
        continue;
      bytes += Buffer.byteLength(JSON.stringify(entry));
      if (result.length > 0 && bytes >= 512_000) break;
      result.push(entry);
      if (result.length >= limit) break;
    }
    return result;
  },
});
