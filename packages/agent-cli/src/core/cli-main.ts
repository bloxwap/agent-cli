import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  commandManifest,
  globalFlags,
  loadAllCommands,
  loadCommand,
  routedCommandNames,
} from '../commands/manifest.js';

interface CliOptions {
  argv?: string[];
  stdin?: AsyncIterable<unknown> & { isTTY?: boolean };
  write?: (chunk: string) => void;
  setExitCode?: (code: number) => void;
}

async function resolveFastMode(
  paper: boolean | undefined,
  configPath: string | undefined,
): Promise<'live' | 'paper'> {
  if (paper === true) return 'paper';
  if (paper === false) return 'live';
  if (process.env.BLOXWAP_MODE === 'paper') return 'paper';
  if (process.env.BLOXWAP_MODE === 'live') return 'live';
  const path = configPath ?? join(homedir(), '.bloxwap', 'config.json');
  try {
    const raw = JSON.parse(await readFile(path, 'utf8')) as { mode?: unknown };
    return raw?.mode === 'paper' ? 'paper' : 'live';
  } catch {
    return 'live';
  }
}

function inspectArgs(argv: string[]) {
  let pretty = false;
  let paper: boolean | undefined;
  let configPath: string | undefined;
  let fastHelp = true;
  let helpRequested = false;
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--pretty') {
      pretty = true;
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      helpRequested = true;
      positional.splice(0, positional.length, 'help');
      continue;
    }
    if (arg === '--paper') {
      paper = true;
      continue;
    }
    if (arg === '--live') {
      paper = false;
      continue;
    }
    if (arg === '--direct') {
      continue;
    }
    if (arg === '--config' || arg.startsWith('--config=')) {
      configPath =
        arg === '--config' ? argv[++i] : arg.slice('--config='.length);
      if (!configPath) fastHelp = false;
      continue;
    }
    if (
      arg === '--network' ||
      arg === '--json' ||
      arg.startsWith('--network=') ||
      arg.startsWith('--json=')
    ) {
      fastHelp = false;
      if (!arg.includes('=')) i++;
      continue;
    }
    if (arg.startsWith('--no-')) {
      fastHelp = false;
      continue;
    }
    if (arg.startsWith('--')) {
      fastHelp = false;
      if (
        !arg.includes('=') &&
        argv[i + 1] !== undefined &&
        !argv[i + 1].startsWith('--')
      )
        i++;
      continue;
    }
    positional.push(arg);
  }
  return { pretty, paper, configPath, fastHelp, helpRequested, positional };
}

export async function runCli(options: CliOptions = {}) {
  const argv = options.argv ?? process.argv.slice(2);
  const stdinStream = options.stdin ?? process.stdin;
  const write =
    options.write ?? ((chunk: string) => process.stdout.write(chunk));
  const setExitCode =
    options.setExitCode ??
    ((code: number) => {
      process.exitCode = code;
    });
  try {
    let stdin = '';
    if (!stdinStream.isTTY) {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      for await (const chunk of stdinStream) {
        const buf = Buffer.isBuffer(chunk)
          ? chunk
          : chunk instanceof Uint8Array
            ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
            : Buffer.from(String(chunk), 'utf8');
        totalBytes += buf.length;
        if (totalBytes > 1_048_576) {
          const { AgentCliError } = await import('../errors/index.js');
          throw new AgentCliError('CONFIG_INVALID', 'JSON input exceeds 1 MiB');
        }
        chunks.push(buf);
      }
      if (chunks.length) stdin = Buffer.concat(chunks, totalBytes).toString('utf8');
    }
    const parsed = inspectArgs(argv);
    const [name = 'help', target] = parsed.positional;
    if (
      parsed.fastHelp &&
      !stdin.trim() &&
      (parsed.helpRequested || name === 'help')
    ) {
      const mode = await resolveFastMode(parsed.paper, parsed.configPath);
      const body = {
        ok: true,
        data: {
          commands: commandManifest.map(({ name: cmdName, description }) => ({
            name: cmdName,
            description,
          })),
          globalFlags: [...globalFlags],
        },
        mode,
        paper: mode === 'paper',
      };
      write(JSON.stringify(body, null, parsed.pretty ? 2 : undefined) + '\n');
      setExitCode(0);
      return;
    }
    if (name === 'help' || (name === 'schema' && !target)) {
      await loadAllCommands();
    } else if (name === 'schema') {
      await loadCommand(target);
    } else {
      await loadCommand(name);
    }
    const { dispatch, setRouting } = await import('./router.js');
    if (routedCommandNames.has(name)) {
      const { routeToRunner } = await import('../runner/rpc.js');
      setRouting(routeToRunner);
    }
    const result = await dispatch(argv, stdin);
    if (!result.context.streaming || !result.body.ok)
      write(
        JSON.stringify(
          result.body,
          null,
          result.context.pretty ? 2 : undefined,
        ) + '\n',
      );
    setExitCode(result.exitCode);
  } catch (error) {
    const { normalizeError } = await import('../errors/index.js');
    const normalized = normalizeError(error);
    write(
      JSON.stringify({ ...normalized.toJSON(), mode: 'live', paper: false }) +
        '\n',
    );
    setExitCode(normalized.exitCode);
  }
}
