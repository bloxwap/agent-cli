import { z } from 'zod';
import { register } from '../core/router.js';
import { loadConfig, saveConfig } from '../core/config.js';
import { AgentCliError } from '../errors/index.js';
register('config', {
  description: 'Get, set or validate local configuration',
  schema: z.object({
    args: z.array(z.string()).default([]),
    yes: z.boolean().default(false),
  }),
  execute: async ({ args, yes }, context) => {
    const [action = 'get', key, value] = args as string[];
    const config = await loadConfig(context.configPath, {});
    if (action === 'validate') return { valid: true, version: config.version };
    if (action === 'get')
      return key
        ? (key
            .split('.')
            .reduce<unknown>(
              (v, k) =>
                v &&
                typeof v === 'object' &&
                !Array.isArray(v) &&
                Object.hasOwn(v, k)
                  ? (v as Record<string, unknown>)[k]
                  : undefined,
              config,
            ) ?? null)
        : config;
    if (action !== 'set' || !key || value === undefined)
      throw new AgentCliError('CONFIG_INVALID', 'Use config set key value');
    if (
      [
        'approval',
        'approvedNetwork',
        'approved',
        'revoked',
        'agentAddress',
        'agentExpiry',
        'revision',
      ].includes(key.split('.')[0])
    )
      throw new AgentCliError(
        'CONFIG_INVALID',
        'Approval state is managed by init, rotate and revoke',
      );
    if (
      key === 'masterAddress' &&
      config.agentAddress &&
      value.toLowerCase() !== config.masterAddress?.toLowerCase()
    )
      throw new AgentCliError(
        'CONFIG_INVALID',
        'Use a separate config for a different master account',
      );
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      parsed = value;
    }
    if (
      key === 'network' &&
      config.approvedNetwork &&
      parsed !== config.approvedNetwork
    )
      throw new AgentCliError(
        'CONFIG_INVALID',
        'Network is pinned to the agent approval; use a separate config for another network',
      );
    if (key === 'mode' && parsed === 'live' && !yes && config.mode !== 'live')
      throw new AgentCliError(
        'CONFIG_INVALID',
        'Switching to live mode requires explicit confirmation; re-run with --yes',
      );
    const updated = structuredClone(config) as Record<string, unknown>;
    const parts = key.split('.');
    let cursor = updated;
    for (const part of parts.slice(0, -1)) {
      if (
        !Object.hasOwn(cursor, part) ||
        !cursor[part] ||
        typeof cursor[part] !== 'object' ||
        Array.isArray(cursor[part])
      )
        throw new AgentCliError('CONFIG_INVALID', 'Unknown config key');
      cursor = cursor[part] as Record<string, unknown>;
    }
    if (
      ['__proto__', 'constructor', 'prototype'].some((p) => parts.includes(p))
    )
      throw new AgentCliError('CONFIG_INVALID', 'Invalid key');
    cursor[parts.at(-1)!] = parsed;
    return saveConfig(updated, context.configPath);
  },
});
