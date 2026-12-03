import { open } from 'node:fs/promises';
import { AgentCliError } from '../errors/index.js';

export async function resolveSecret(
  ref: string | undefined,
  env = process.env,
): Promise<string> {
  if (!ref)
    throw new AgentCliError('CONFIG_INVALID', 'Missing secret reference');
  if (ref.startsWith('env:')) {
    const value = env[ref.slice(4)];
    if (value) return value;
  }
  if (ref.startsWith('file:')) {
    const path = ref.slice(5);
    const file = await open(path, 'r');
    try {
      const info = await file.stat();
      if (process.platform !== 'win32' && (info.mode & 0o077) !== 0)
        throw new AgentCliError(
          'CONFIG_INVALID',
          'Secret file must have mode 0600',
        );
      return (await file.readFile('utf8')).trim();
    } finally {
      await file.close();
    }
  }
  throw new AgentCliError('CONFIG_INVALID', 'Secret unavailable');
}
