import { z } from 'zod';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { register } from '../core/router.js';
import { atomicWrite } from '../core/config.js';
import { AgentCliError } from '../errors/index.js';
declare const __AGENT_CLI_EMBED_SKILL__: boolean | undefined;

async function loadPackagedSkill(): Promise<{
  cliVersion: string;
  skillContent: string;
}> {
  if (
    typeof __AGENT_CLI_EMBED_SKILL__ === 'boolean' &&
    !__AGENT_CLI_EMBED_SKILL__
  ) {
    const [skillContent, manifest] = await Promise.all([
      readFile(new URL('../SKILL.md', import.meta.url), 'utf8'),
      readFile(new URL('../package.json', import.meta.url), 'utf8'),
    ]);
    const { version } = JSON.parse(manifest) as { version: string };
    return { cliVersion: version, skillContent };
  } else {
    const { cliVersion, skillContent } = await import(
      '../core/skill-content.js'
    );
    return { cliVersion, skillContent };
  }
}

export async function installSkill(
  target: 'claude' | 'codex',
  options: { home?: string; codexHome?: string; force?: boolean } = {},
) {
  const { cliVersion, skillContent } = await loadPackagedSkill();
  const home = options.home ?? homedir();
  const root =
    target === 'codex'
      ? (options.codexHome ?? process.env.CODEX_HOME ?? join(home, '.codex'))
      : join(home, '.claude');
  const path = join(root, 'skills', 'agent-cli', 'SKILL.md');
  try {
    const existing = await readFile(path, 'utf8');
    if (existing === skillContent)
      return { target, path, version: cliVersion, changed: false };
    if (!options.force)
      throw new AgentCliError(
        'CONFIG_INVALID',
        'Skill already exists with different content; use --force to replace',
      );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  await atomicWrite(path, skillContent);
  return { target, path, version: cliVersion, changed: true };
}
register('skill', {
  description:
    'Install packaged version-matched skill for Claude Code or Codex',
  schema: z.object({
    args: z.array(z.string()).default(['install']),
    target: z.enum(['claude', 'codex']).default('codex'),
    force: z.boolean().default(false),
  }),
  execute: async (input) => {
    if ((input.args as string[])[0] !== 'install')
      throw new AgentCliError(
        'CONFIG_INVALID',
        'Use skill install --target claude|codex',
      );
    return installSkill(input.target as 'claude' | 'codex', {
      force: input.force as boolean,
    });
  },
});
