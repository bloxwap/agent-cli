import { assertSafeInput } from '../wallet/safety.js';
import {
  createServer,
  createConnection,
  type Server,
  type Socket,
} from 'node:net';
import { chmod, unlink, lstat, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import { z } from 'zod';
import {
  stateDir,
  loadConfig,
  readStoredConfig,
  atomicWrite,
} from '../core/config.js';
import { type Mode } from '../core/mode.js';
import {
  AgentCliError,
  errorDefaults,
  normalizeError,
  type ErrorCode,
} from '../errors/index.js';
import { commands, type Context } from '../core/router.js';
import {
  readRunnerPidState,
  runnerPidPath,
  runningInfo,
  type Runner,
} from './lifecycle.js';
interface RpcAuth {
  secret: string;
  token: string;
  pid: number;
}
export function rpcAuth(runner: Runner): RpcAuth {
  return {
    secret: runner.ipcSecret,
    token: runner.info.token,
    pid: runner.info.pid,
  };
}
function safeEqual(actual: unknown, expected: string): boolean {
  if (typeof actual !== 'string') return false;
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
export function pingRequestMac(secret: string, nonce: string): string {
  return createHmac('sha256', secret)
    .update(`bloxwap:ping-req:${nonce}`)
    .digest('base64url');
}
export function pingResponseMac(
  secret: string,
  nonce: string,
  token: string,
  pid: number,
): string {
  return createHmac('sha256', secret)
    .update(`bloxwap:ping-res:${nonce}:${token}:${pid}`)
    .digest('base64url');
}
export function commandRequestMac(
  secret: string,
  nonce: string,
  method: string,
): string {
  return createHmac('sha256', secret)
    .update(`bloxwap:req:${nonce}:${method}`)
    .digest('base64url');
}
function validNonce(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 16 && value.length <= 128;
}
function verifyPingRequest(
  secret: string,
  params: Record<string, unknown>,
): string | null {
  if (!validNonce(params.nonce)) return null;
  return safeEqual(params.auth, pingRequestMac(secret, params.nonce))
    ? params.nonce
    : null;
}
function verifyCommandAuth(
  secret: string,
  method: string,
  auth: unknown,
): boolean {
  if (!auth || typeof auth !== 'object' || Array.isArray(auth)) return false;
  const record = auth as Record<string, unknown>;
  if (!validNonce(record.nonce)) return false;
  return safeEqual(record.mac, commandRequestMac(secret, record.nonce, method));
}
export const socketPath = (directory = stateDir(), secret?: string) => {
  if (process.platform === 'win32') {
    if (!secret || !/^[0-9a-f]{32,}$/i.test(secret))
      throw new AgentCliError(
        'CONFIG_INVALID',
        'Windows runner IPC requires a per-session secret',
      );
    return `\\\\.\\pipe\\bloxwap-${createHash('sha256')
      .update(`${directory}\0${secret}`)
      .digest('hex')
      .slice(0, 32)}`;
  }
  return join(directory, 'run.sock');
};
const aliases: Record<string, string> = {
  'status.get': 'status',
  'market.get': 'market',
  'balance.get': 'balance',
  'positions.get': 'positions',
  'orders.get': 'orders',
  'order.place': 'order',
  'order.cancel': 'cancel',
  'order.modify': 'modify',
  'leverage.set': 'leverage',
  'config.get': 'config',
  'runner.shutdown': 'shutdown',
};
const routedCommands = new Set([
  'market',
  'status',
  'balance',
  'positions',
  'orders',
  'order',
  'cancel',
  'modify',
  'leverage',
  'rotate',
  'revoke',
]);
export const MAX_RPC_BYTES = 1_048_576;
const MAX_QUEUED_REQUESTS = 64;
const MAX_QUEUED_BYTES = 4 * MAX_RPC_BYTES;
const requestSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string().max(128), z.number().finite(), z.null()]),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).default({}),
});
const contextSchema = z
  .object({
    configPath: z.string().min(1).optional(),
    network: z.enum(['mainnet', 'testnet']).optional(),
    mode: z.enum(['live', 'paper']).optional(),
  })
  .strict();
export async function rpcServer(
  runner: Runner,
  context: Context,
  execute?: (name: string, input: Record<string, unknown>) => Promise<unknown>,
): Promise<Server> {
  if (
    process.platform === 'win32' &&
    process.env.BLOXWAP_ALLOW_WINDOWS_PIPE !== '1'
  )
    throw new AgentCliError(
      'POLICY_REJECTED',
      'Windows named pipes cannot enforce current-user-only ACLs from Node.js; use --direct mode or set BLOXWAP_ALLOW_WINDOWS_PIPE=1 on single-user hosts',
    );
  const path = socketPath(runner.directory, runner.ipcSecret);
  let queue = Promise.resolve();
  const sockets = new Set<Socket>();
  let stopping = false;
  let queued = 0;
  let queuedBytes = 0;
  const cfgPath = context.configPath ?? join(stateDir(), 'config.json');
  const resolvedCfgPath = resolve(cfgPath);
  const readConfigFingerprint = () =>
    stat(cfgPath, { bigint: true })
      .then((s) => `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`)
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return 'missing';
        throw error;
      });
  const savedMode = (await readStoredConfig(cfgPath))?.mode ?? 'live';
  let lastConfigFingerprint = await readConfigFingerprint();
  let lastDiskMode: Mode | undefined = savedMode;
  const server = createServer((socket) => {
    if (stopping || sockets.size >= 128) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    let buffer = '';
    socket.setEncoding('utf8');
    socket.setTimeout(30_000, () => socket.destroy());
    socket.on('data', (chunk) => {
      if (socket.writableLength > MAX_RPC_BYTES) {
        socket.destroy();
        return;
      }
      buffer += chunk;
      if (Buffer.byteLength(buffer) > MAX_RPC_BYTES) {
        socket.destroy();
        return;
      }
      let end: number;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        // Health checks never wait behind a command or external service.
        let preparsed: z.infer<typeof requestSchema> | undefined;
        try {
          const parsed = requestSchema.safeParse(JSON.parse(line));
          if (parsed.success) {
            if (parsed.data.method === 'runner.ping') {
              const nonce = verifyPingRequest(
                runner.ipcSecret,
                parsed.data.params,
              );
              if (!nonce) {
                const denied = new AgentCliError(
                  'AGENT_NOT_APPROVED',
                  'Unauthorized runner request',
                ).toJSON();
                socket.write(
                  JSON.stringify({
                    jsonrpc: '2.0',
                    id: parsed.data.id,
                    error: {
                      code: -32000,
                      message: denied.message,
                      data: denied,
                    },
                  }) + '\n',
                );
                continue;
              }
              socket.write(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: parsed.data.id,
                  result: {
                    pid: runner.info.pid,
                    proof: pingResponseMac(
                      runner.ipcSecret,
                      nonce,
                      runner.info.token,
                      runner.info.pid,
                    ),
                  },
                }) + '\n',
              );
              continue;
            }
            if (
              !verifyCommandAuth(
                runner.ipcSecret,
                parsed.data.method,
                parsed.data.params.__auth,
              )
            ) {
              const denied = new AgentCliError(
                'AGENT_NOT_APPROVED',
                'Unauthorized runner request',
              ).toJSON();
              socket.write(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: parsed.data.id,
                  error: {
                    code: -32000,
                    message: denied.message,
                    data: denied,
                  },
                }) + '\n',
              );
              continue;
            }
            preparsed = parsed.data;
          }
        } catch {
          /* the queued parser returns a normalized error */
        }
        const bytes = Buffer.byteLength(line);
        if (
          stopping ||
          queued >= MAX_QUEUED_REQUESTS ||
          queuedBytes + bytes > MAX_QUEUED_BYTES
        ) {
          socket.destroy();
          return;
        }
        queued++;
        queuedBytes += bytes;
        queue = queue
          .then(async () => {
            let id: unknown = null;
            let actionName = '';
            let cloid: unknown;
            try {
              if (stopping)
                throw new AgentCliError(
                  'RUNNER_NOT_RUNNING',
                  'Runner stopping',
                );
              const request =
                preparsed ?? requestSchema.parse(JSON.parse(line));
              id = request.id;
              let metadata: z.infer<typeof contextSchema> | undefined;
              if (request.params.__context !== undefined) {
                const parsedContext = contextSchema.safeParse(
                  request.params.__context,
                );
                if (!parsedContext.success)
                  throw new AgentCliError(
                    'CONFIG_INVALID',
                    'Invalid runner context',
                  );
                metadata = parsedContext.data;
              }
              if (
                metadata &&
                ((metadata.network &&
                  metadata.network !== runner.config.network) ||
                  (metadata.configPath &&
                    resolve(metadata.configPath) !== resolvedCfgPath))
              )
                throw new AgentCliError(
                  'CONFIG_INVALID',
                  'Runner belongs to a different config or network',
                );
              const name = Object.hasOwn(aliases, request.method)
                ? aliases[request.method]
                : request.method;
              actionName = name;
              cloid = request.params.cloid;
              if (name === 'runner.ping') {
                const nonce = verifyPingRequest(
                  runner.ipcSecret,
                  request.params,
                );
                if (!nonce)
                  throw new AgentCliError(
                    'AGENT_NOT_APPROVED',
                    'Unauthorized runner request',
                  );
                socket.write(
                  JSON.stringify({
                    jsonrpc: '2.0',
                    id,
                    result: {
                      pid: runner.info.pid,
                      proof: pingResponseMac(
                        runner.ipcSecret,
                        nonce,
                        runner.info.token,
                        runner.info.pid,
                      ),
                    },
                  }) + '\n',
                );
                return;
              }
              if (
                !verifyCommandAuth(
                  runner.ipcSecret,
                  request.method,
                  request.params.__auth,
                )
              )
                throw new AgentCliError(
                  'AGENT_NOT_APPROVED',
                  'Unauthorized runner request',
                );
              const pinned: Mode =
                runner.config.mode === 'paper' ? 'paper' : 'live';
              if (metadata?.mode && metadata.mode !== pinned)
                throw new AgentCliError(
                  'CONFIG_INVALID',
                  'Runner mode does not match the caller',
                  { runnerMode: pinned, requested: metadata.mode },
                );
              {
                const fp = await readConfigFingerprint();
                if (fp !== lastConfigFingerprint) {
                  lastDiskMode = (await readStoredConfig(cfgPath))?.mode;
                  lastConfigFingerprint = fp;
                }
                if (lastDiskMode && lastDiskMode !== savedMode)
                  throw new AgentCliError(
                    'CONFIG_INVALID',
                    'Runner mode does not match the saved config; restart the runner',
                    { runnerMode: pinned, configMode: lastDiskMode },
                  );
              }
              if (name === 'shutdown') {
                socket.write(
                  JSON.stringify({
                    jsonrpc: '2.0',
                    id,
                    result: { stopping: true },
                  }) + '\n',
                );
                setImmediate(() => {
                  void runner.shutdown();
                });
                return;
              }
              if (!routedCommands.has(name) && name !== 'config')
                throw new AgentCliError(
                  'CONFIG_INVALID',
                  'Unknown runner method',
                );
              const command = commands.get(name);
              if (!command && !execute)
                throw new AgentCliError('CONFIG_INVALID', 'Unavailable method');
              const { __context, __auth, ...params } = request.params;
              void __context;
              void __auth;
              assertSafeInput(params);
              const input = name === 'config' ? { args: ['get'] } : params;
              const parsed = command?.schema.safeParse(input);
              if (parsed && !parsed.success)
                throw new AgentCliError(
                  'CONFIG_INVALID',
                  'Invalid runner input',
                );
              const data = execute
                ? await execute(name, input)
                : await command!.execute(
                    parsed!.data as Record<string, unknown>,
                    { ...context, runner: true, paper: pinned === 'paper' },
                  );
              const encoded =
                JSON.stringify({ jsonrpc: '2.0', id, result: data }) + '\n';
              if (Buffer.byteLength(encoded) > MAX_RPC_BYTES) {
                if (
                  [
                    'order',
                    'cancel',
                    'modify',
                    'leverage',
                    'rotate',
                    'revoke',
                  ].includes(name)
                ) {
                  const resultPath = join(
                    runner.directory,
                    'results',
                    randomUUID() + '.json',
                  );
                  try {
                    await atomicWrite(resultPath, JSON.stringify(data));
                  } catch {
                    throw new AgentCliError(
                      'INTERNAL',
                      'Action completed but its oversized result could not be persisted',
                      { outcome: 'accepted', cloid, receiptUnavailable: true },
                      false,
                    );
                  }
                  if (!socket.destroyed)
                    socket.write(
                      JSON.stringify({
                        jsonrpc: '2.0',
                        id,
                        result: { outcome: 'accepted', resultPath, cloid },
                      }) + '\n',
                    );
                  return;
                }
                throw new AgentCliError(
                  'CONFIG_INVALID',
                  'Runner response exceeds frame limit; request a smaller page',
                  { maxBytes: MAX_RPC_BYTES },
                  false,
                );
              }
              if (!socket.destroyed) socket.write(encoded);
            } catch (error) {
              const normalized =
                error instanceof SyntaxError || error instanceof z.ZodError
                  ? new AgentCliError(
                      'CONFIG_INVALID',
                      'Invalid JSON-RPC request',
                    )
                  : normalizeError(error);
              let errorData = normalized.toJSON();
              if (
                Buffer.byteLength(JSON.stringify(errorData)) >
                MAX_RPC_BYTES / 2
              ) {
                const resultPath = join(
                  runner.directory,
                  'results',
                  randomUUID() + '.json',
                );
                let saved = false;
                try {
                  await atomicWrite(resultPath, JSON.stringify(errorData));
                  saved = true;
                } catch {
                  /* preserve the action outcome even when the receipt cannot be written */
                }
                const details = normalized.details as
                  { outcome?: unknown } | undefined;
                errorData = new AgentCliError(
                  normalized.code,
                  normalized.message.slice(0, 1000),
                  {
                    outcome:
                      details?.outcome ??
                      (routedCommands.has(actionName) ? 'unknown' : undefined),
                    cloid,
                    ...(saved ? { resultPath } : { receiptUnavailable: true }),
                  },
                  false,
                ).toJSON();
              }
              if (!socket.destroyed)
                socket.write(
                  JSON.stringify({
                    jsonrpc: '2.0',
                    id,
                    error: {
                      code: -32000,
                      message: normalized.message.slice(0, 1000),
                      data: errorData,
                    },
                  }) + '\n',
                );
            }
          })
          .finally(() => {
            queued--;
            queuedBytes -= bytes;
          })
          .catch((error) => {
            runner.logger.log('error', 'RPC write failed', {
              error: String(error),
            });
            socket.destroy();
          });
      }
    });
    socket.on('error', () => {});
  });
  if (process.platform !== 'win32') {
    try {
      const stale = await lstat(path);
      if (!stale.isSocket())
        throw new AgentCliError(
          'CONFIG_INVALID',
          'Runner socket path contains a non-socket file',
        );
      await unlink(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => {
      server.off('error', reject);
      resolve();
    });
  });
  if (process.platform !== 'win32') await chmod(path, 0o600);
  runner.onStopAdmission(async () => {
    stopping = true;
    const closed = new Promise<void>((resolve) =>
      server.close(() => resolve()),
    );
    await queue;
    for (const socket of sockets) socket.destroy();
    await closed;
    if (process.platform !== 'win32') await unlink(path).catch(() => {});
  });
  return server;
}
export function rpcCall(
  method: string,
  params: Record<string, unknown> = {},
  path?: string,
  timeoutMs = 15_000,
  auth?: RpcAuth,
): Promise<unknown> {
  const targetPath = path ?? socketPath(stateDir(), auth?.secret);
  const id = 1;
  const isPing = method === 'runner.ping';
  const handshakeNonce = auth ? randomBytes(16).toString('hex') : undefined;
  let initialPayload: string;
  try {
    // Validate params serializability before opening the socket so BigInt /
    // circular payloads reject cleanly instead of throwing inside 'connect'.
    JSON.stringify(params);
    if (auth && isPing) {
      initialPayload =
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'runner.ping',
          params: {
            ...params,
            nonce: handshakeNonce,
            auth: pingRequestMac(auth.secret, handshakeNonce!),
          },
        }) + '\n';
    } else if (auth) {
      initialPayload =
        JSON.stringify({
          jsonrpc: '2.0',
          id: 'auth',
          method: 'runner.ping',
          params: {
            nonce: handshakeNonce,
            auth: pingRequestMac(auth.secret, handshakeNonce!),
          },
        }) + '\n';
    } else {
      initialPayload =
        JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
    }
  } catch (error) {
    return Promise.reject(normalizeError(error));
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
    return Promise.reject(
      new AgentCliError('CONFIG_INVALID', 'Invalid runner timeout'),
    );
  return new Promise((resolve, reject) => {
    const socket = createConnection(targetPath);
    let buffer = '';
    let settled = false;
    let stage: 'handshake' | 'command' =
      auth && !isPing ? 'handshake' : 'command';
    const settleResolve = (value: unknown) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const settleReject = (error: unknown) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    socket.setEncoding('utf8');
    socket.setTimeout(timeoutMs, () =>
      socket.destroy(
        new AgentCliError(
          'NETWORK_ERROR',
          'Runner timed out; reconcile exchange state before retry',
        ),
      ),
    );
    socket.once('connect', () => {
      try {
        socket.write(initialPayload);
      } catch (error) {
        settleReject(normalizeError(error));
        socket.destroy();
      }
    });
    socket.on('data', (chunk) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer) > MAX_RPC_BYTES) {
        socket.destroy(new Error('Oversize runner response'));
        return;
      }
      let newline: number;
      while (!settled && (newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        try {
          const response: unknown = JSON.parse(line);
          if (
            !response ||
            typeof response !== 'object' ||
            Array.isArray(response)
          )
            throw new AgentCliError('NETWORK_ERROR', 'Invalid runner response');
          const frame = response as {
            jsonrpc?: unknown;
            id?: unknown;
            error?: unknown;
            result?: unknown;
          };
          if (stage === 'handshake') {
            const res =
              frame.result &&
              typeof frame.result === 'object' &&
              !Array.isArray(frame.result)
                ? (frame.result as { pid?: unknown; proof?: unknown })
                : undefined;
            if (
              frame.jsonrpc !== '2.0' ||
              frame.id !== 'auth' ||
              frame.error ||
              !auth ||
              res?.pid !== auth.pid ||
              !safeEqual(
                res?.proof,
                pingResponseMac(
                  auth.secret,
                  handshakeNonce!,
                  auth.token,
                  auth.pid,
                ),
              )
            )
              throw new AgentCliError(
                'CONFIG_INVALID',
                'Runner failed mutual authentication',
              );
            stage = 'command';
            const reqNonce = randomBytes(16).toString('hex');
            socket.write(
              JSON.stringify({
                jsonrpc: '2.0',
                id,
                method,
                params: {
                  ...params,
                  __auth: {
                    nonce: reqNonce,
                    mac: commandRequestMac(auth.secret, reqNonce, method),
                  },
                },
              }) + '\n',
            );
            continue;
          }
          if (frame.jsonrpc !== '2.0' || frame.id !== id)
            throw new AgentCliError('NETWORK_ERROR', 'Invalid runner response');
          if (frame.error) {
            const rawErr =
              typeof frame.error === 'object' && !Array.isArray(frame.error)
                ? (frame.error as { message?: unknown; data?: unknown })
                : null;
            const data =
              rawErr?.data &&
              typeof rawErr.data === 'object' &&
              !Array.isArray(rawErr.data)
                ? (rawErr.data as {
                    code?: unknown;
                    message?: unknown;
                    details?: unknown;
                    retryable?: unknown;
                  })
                : null;
            const code: ErrorCode =
              typeof data?.code === 'string' &&
              Object.hasOwn(errorDefaults, data.code)
                ? (data.code as ErrorCode)
                : 'INTERNAL';
            const message =
              typeof data?.message === 'string'
                ? data.message
                : typeof rawErr?.message === 'string'
                  ? rawErr.message
                  : 'Invalid runner error';
            const err = new AgentCliError(
              code,
              message,
              data?.details ?? null,
              typeof data?.retryable === 'boolean' ? data.retryable : undefined,
            );
            settleReject(err);
          } else {
            if (auth && isPing) {
              const res =
                frame.result &&
                typeof frame.result === 'object' &&
                !Array.isArray(frame.result)
                  ? (frame.result as { pid?: unknown; proof?: unknown })
                  : undefined;
              if (
                res?.pid !== auth.pid ||
                !safeEqual(
                  res?.proof,
                  pingResponseMac(
                    auth.secret,
                    handshakeNonce!,
                    auth.token,
                    auth.pid,
                  ),
                )
              )
                throw new AgentCliError(
                  'CONFIG_INVALID',
                  'Runner failed mutual authentication',
                );
            }
            settleResolve(frame.result);
          }
          socket.end();
        } catch (error) {
          settleReject(
            error instanceof AgentCliError
              ? error
              : new AgentCliError(
                  'NETWORK_ERROR',
                  error instanceof Error
                    ? error.message
                    : 'Invalid runner response',
                ),
          );
          socket.destroy();
        }
      }
    });
    socket.once('error', (error) =>
      settleReject(
        error instanceof AgentCliError
          ? error
          : new AgentCliError(
              ['ENOENT', 'ECONNREFUSED'].includes(
                (error as NodeJS.ErrnoException).code ?? '',
              )
                ? 'RUNNER_NOT_RUNNING'
                : 'NETWORK_ERROR',
              error.message,
            ),
      ),
    );
    socket.once('end', () => {
      if (!settled)
        settleReject(
          new AgentCliError(
            'NETWORK_ERROR',
            'Runner disconnected; reconcile exchange state',
          ),
        );
    });
  });
}
export async function routeToRunner(
  name: string,
  input: Record<string, unknown>,
  context: Context,
) {
  if (
    context.runner ||
    context.direct ||
    process.env.BLOXWAP_DIRECT === '1' ||
    !routedCommands.has(name)
  )
    return { routed: false as const };
  const config = await loadConfig(context.configPath);
  const mode: Mode =
    context.paper === true
      ? 'paper'
      : context.paper === false
        ? 'live'
        : config.mode;
  // Paper commands always execute locally against the paper store; they must
  // never be routed to a live runner (or vice versa).
  if (mode === 'paper') return { routed: false as const };
  // Never connect to IPC unless a live, ready runner.pid with a per-session
  // secret exists in the user's private state directory.
  const pidState = await readRunnerPidState(runnerPidPath('live'));
  if (pidState.state === 'missing') {
    if (config.runnerFallback) return { routed: false as const };
    throw new AgentCliError('RUNNER_NOT_RUNNING', 'Runner is not running');
  }
  if (pidState.state !== 'ready')
    throw new AgentCliError('RUNNER_NOT_RUNNING', 'Runner is not ready');
  const auth: RpcAuth = {
    secret: pidState.secret,
    token: pidState.info.token,
    pid: pidState.info.pid,
  };
  try {
    return {
      routed: true as const,
      data: await rpcCall(
        name,
        {
          ...input,
          __context: {
            configPath: context.configPath ?? join(stateDir(), 'config.json'),
            network: context.network ?? config.network,
            mode,
          },
        },
        socketPath(stateDir(), pidState.secret),
        15_000,
        auth,
      ),
    };
  } catch (error) {
    if (
      error instanceof AgentCliError &&
      error.code === 'RUNNER_NOT_RUNNING' &&
      config.runnerFallback &&
      !(await runningInfo())
    )
      return { routed: false as const };
    if (
      error instanceof AgentCliError &&
      error.code === 'NETWORK_ERROR' &&
      ['order', 'cancel', 'modify', 'leverage', 'rotate', 'revoke'].includes(
        name,
      )
    ) {
      const details =
        error.details && typeof error.details === 'object'
          ? (error.details as Record<string, unknown>)
          : {};
      throw new AgentCliError(
        'NETWORK_ERROR',
        error.message,
        {
          ...details,
          outcome: 'unknown',
          cloid: details.cloid ?? input.cloid ?? null,
          intentId: input.intentId ?? null,
        },
        false,
      );
    }
    throw error;
  }
}
