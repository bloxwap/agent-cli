import { z } from 'zod';
import { withFileLock } from '../core/lock.js';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWrite, type Config, stateDir } from '../core/config.js';
import { AgentCliError } from '../errors/index.js';
import { events } from '../runner/events.js';
export function assertAgentValid(config: Config, now = Date.now()) {
  if (
    !Number.isFinite(now) ||
    !Number.isFinite(config.agentExpiry) ||
    config.agentExpiry! <= now
  )
    throw new AgentCliError('AGENT_EXPIRED', 'Rotate expired agent');
}
export async function expiryWarnings(
  config: Config,
  options: {
    now?: number;
    path?: string;
    emit?: (data: unknown) => Promise<void>;
  } = {},
) {
  const expiry = config.agentExpiry;
  if (!expiry) return [];
  const now = options.now ?? Date.now();
  if (!Number.isFinite(now))
    throw new AgentCliError('CONFIG_INVALID', 'Invalid clock timestamp');
  const days = (expiry - now) / 86400000;
  const due = config.expiryWarningDays.filter((threshold) => days <= threshold);
  if (!due.length) return [];
  const path = options.path ?? join(stateDir(), 'expiry-warnings.json');
  const scope = `${config.network}:${config.masterAddress?.toLowerCase() ?? 'uninitialized'}`;
  return withFileLock(path + '.lock', async () => {
    let emitted: string[] = [];
    try {
      const parsed = z
        .array(z.string())
        .safeParse(JSON.parse(await readFile(path, 'utf8')));
      if (!parsed.success)
        throw new AgentCliError(
          'CONFIG_INVALID',
          'Invalid expiry warning state',
          { path },
        );
      emitted = parsed.data;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        if (error instanceof AgentCliError) throw error;
        throw new AgentCliError(
          'CONFIG_INVALID',
          'Invalid expiry warning state',
          { path },
        );
      }
    }
    const emittedSet = new Set(emitted);
    const warnings = [];
    for (const threshold of due) {
      const key = `${scope}:${config.agentAddress?.toLowerCase()}:${expiry}:${threshold}`;
      if (!emittedSet.has(key)) {
        const warning = {
          scope,
          eventId: `expiry:${key}`,
          agentAddress: config.agentAddress,
          expiry: expiry,
          daysRemaining: String(Math.max(0, days)),
          threshold: String(threshold),
        };
        await (
          options.emit ??
          (async (data) => {
            await events.append('agent_expiry_warning', data);
          })
        )(warning);
        emittedSet.add(key);
        emitted.push(key);
        warnings.push(warning);
      }
    }
    if (warnings.length) await atomicWrite(path, JSON.stringify(emitted));
    return warnings;
  });
}
