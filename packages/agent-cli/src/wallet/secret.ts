import { open } from 'node:fs/promises';
import { AgentCliError } from '../errors/index.js';

export async function resolveSecret(
  ref: string | undefined,
  env = process.env,
): Promise<string> {
  if (!ref)
    throw new AgentCliError('CONFIG_INVALID', 'Missing secret reference');
  if (ref.startsWith('env:')) {
    const key = ref.slice(4);
    if (
      key &&
      env &&
      Object.hasOwn(env, key) &&
      typeof env[key] === 'string' &&
      env[key].length > 0
    )
      return env[key];
  }
  if (ref.startsWith('file:')) {
    const path = ref.slice(5);
    if (!path || path.includes('\0'))
      throw new AgentCliError('CONFIG_INVALID', 'Invalid secret file path');
    let file;
    try {
      file = await open(path, 'r');
    } catch {
      throw new AgentCliError('CONFIG_INVALID', 'Secret file unreadable');
    }
    try {
      const info = await file.stat();
      if (!info.isFile())
        throw new AgentCliError(
          'CONFIG_INVALID',
          'Secret path must be a regular file',
        );
      if (process.platform !== 'win32' && (info.mode & 0o077) !== 0)
        throw new AgentCliError(
          'CONFIG_INVALID',
          'Secret file must have mode 0600',
        );
      return (await file.readFile('utf8')).trim();
    } catch (error) {
      if (error instanceof AgentCliError) throw error;
      throw new AgentCliError('CONFIG_INVALID', 'Secret file unreadable');
    } finally {
      await file.close();
    }
  }
  throw new AgentCliError('CONFIG_INVALID', 'Secret unavailable');
}
