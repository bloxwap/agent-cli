import { beforeEach, describe, expect, test, vi } from 'vitest';
import { migrate, type Config } from '../src/core/config.js';
import type { Context } from '../src/core/router.js';

interface MockRunnerInstance {
  config: Config;
  directory?: string;
  info: {
    pid: number;
    startedAt: number;
    network: Config['network'];
    ready: boolean;
    token: string;
  };
  logger: {
    log: ReturnType<typeof vi.fn>;
    flush: ReturnType<typeof vi.fn<() => Promise<void>>>;
  };
  shutdownHooks: (() => Promise<void>)[];
  start: ReturnType<typeof vi.fn>;
  signals: ReturnType<typeof vi.fn>;
  onShutdown: ReturnType<typeof vi.fn>;
  markReady: ReturnType<typeof vi.fn<() => Promise<void>>>;
  shutdown: ReturnType<typeof vi.fn<() => Promise<void>>>;
}

const mocks = vi.hoisted(() => {
  const state: {
    config: Config;
    startInfo: {
      existing: boolean;
      pid: number;
      startedAt: number;
      network: 'mainnet' | 'testnet';
      ready: boolean;
      token: string;
    };
    lastRunner: MockRunnerInstance | undefined;
  } = {
    config: {} as Config,
    startInfo: {
      existing: false,
      pid: 42,
      startedAt: 1000,
      network: 'testnet',
      ready: false,
      token: 'tok-1',
    },
    lastRunner: undefined,
  };

  const detachRunner = vi.fn(async () => ({
    pid: 99,
    startedAt: 2000,
    network: 'testnet' as const,
    ready: true,
    token: 'tok-detach',
  }));
  const runnerPidPath = vi.fn((mode: 'live' | 'paper' = 'live') =>
    `/tmp/mock-${mode}.pid`,
  );
  const setActiveRunner = vi.fn();
  const rpcServer = vi.fn(async () => {});
  const loadAllCommands = vi.fn(async () => {});
  const startPaperEngine = vi.fn(
    async (
      _runner: unknown,
      _emit: (type: string, data: unknown) => Promise<void>,
    ) => {},
  );
  const startSubscriptions = vi.fn(
    async (
      _runner: unknown,
      _emit: (type: string, data: unknown) => Promise<void>,
    ) => ({ state: 'connected' }),
  );
  const startHeartbeat = vi.fn();
  const executionScope = vi.fn(async (cfg: Config) =>
    cfg.mode === 'paper' ? 'paper:sess-1' : `${cfg.network}:0xmaster`,
  );
  const eventsAppend = vi.fn(async () => {});
  const eventsFlush = vi.fn(async () => {});
  const paperEventsAppend = vi.fn(async () => {});
  const paperEventsFlush = vi.fn(async () => {});
  const commandConfig = vi.fn(async () => state.config);

  class MockRunner {
    info: MockRunnerInstance['info'];
    logger: MockRunnerInstance['logger'];
    shutdownHooks: (() => Promise<void>)[] = [];
    start = vi.fn(async (loadSigner?: () => Promise<unknown>) => {
      if (!state.startInfo.existing && loadSigner) await loadSigner();
      return state.startInfo;
    });
    signals = vi.fn();
    onShutdown = vi.fn((cb: () => Promise<void>) => {
      this.shutdownHooks.push(cb);
    });
    markReady = vi.fn(async () => {
      this.info.ready = true;
    });
    shutdown = vi.fn(async () => {
      for (const hook of this.shutdownHooks) await hook();
    });
    constructor(
      readonly config: Config,
      readonly directory?: string,
    ) {
      this.info = {
        pid: 42,
        startedAt: 1000,
        network: config.network,
        ready: false,
        token: 'tok-1',
      };
      this.logger = {
        log: vi.fn(),
        flush: vi.fn(async () => {}),
      };
      state.lastRunner = this;
    }
  }

  return {
    state,
    MockRunner,
    detachRunner,
    runnerPidPath,
    setActiveRunner,
    rpcServer,
    loadAllCommands,
    startPaperEngine,
    startSubscriptions,
    startHeartbeat,
    executionScope,
    eventsAppend,
    eventsFlush,
    paperEventsAppend,
    paperEventsFlush,
    commandConfig,
  };
});

vi.mock('../src/runner/lifecycle.js', () => ({
  Runner: mocks.MockRunner,
  detachRunner: mocks.detachRunner,
  runnerPidPath: mocks.runnerPidPath,
  setActiveRunner: mocks.setActiveRunner,
}));

vi.mock('../src/runner/rpc.js', () => ({
  rpcServer: mocks.rpcServer,
}));

vi.mock('../src/commands/manifest.js', () => ({
  loadAllCommands: mocks.loadAllCommands,
}));

vi.mock('../src/paper/engine.js', () => ({
  startPaperEngine: mocks.startPaperEngine,
}));

vi.mock('../src/runner/subscriptions.js', () => ({
  startSubscriptions: mocks.startSubscriptions,
}));

vi.mock('../src/runner/health.js', () => ({
  startHeartbeat: mocks.startHeartbeat,
}));

vi.mock('../src/core/operations.js', () => ({
  executionScope: mocks.executionScope,
}));

vi.mock('../src/runner/events.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/runner/events.js')>();
  return {
    ...original,
    events: {
      append: mocks.eventsAppend,
      flush: mocks.eventsFlush,
    },
    paperEvents: {
      append: mocks.paperEventsAppend,
      flush: mocks.paperEventsFlush,
    },
  };
});

vi.mock('../src/commands/read.js', () => ({
  commandConfig: mocks.commandConfig,
}));

import { commands } from '../src/core/router.js';
import '../src/commands/run.js';

function runCommand(
  input: { detach?: boolean; daemon?: boolean; paper?: boolean },
  context: Context = { pretty: false },
) {
  const command = commands.get('run')!;
  const parsed = command.schema.parse(input) as Record<string, unknown>;
  return command.execute(parsed, context);
}

describe('run command coverage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.state.config = migrate({ mode: 'live', network: 'testnet' });
    mocks.state.startInfo = {
      existing: false,
      pid: 42,
      startedAt: 1000,
      network: 'testnet',
      ready: false,
      token: 'tok-1',
    };
    mocks.state.lastRunner = undefined;
    mocks.startPaperEngine.mockImplementation(async () => {});
    mocks.startSubscriptions.mockImplementation(async () => ({
      state: 'connected',
    }));
  });

  test('detach passes configPath, network, and --paper when input.paper is true', async () => {
    const result = await runCommand(
      { detach: true, paper: true },
      { pretty: false, configPath: '/tmp/cfg.json', network: 'mainnet' },
    );
    expect(result).toMatchObject({ paper: true, pid: 99, ready: true });
    expect(mocks.detachRunner).toHaveBeenCalledWith(
      ['--config', '/tmp/cfg.json', '--network', 'mainnet', '--paper'],
      '/tmp/mock-paper.pid',
    );
    expect(mocks.runnerPidPath).toHaveBeenCalledWith('paper');
  });

  test('daemon resolves live mode without optional flags and respects config.mode=paper', async () => {
    const liveResult = await runCommand({ daemon: true }, { pretty: false });
    expect(liveResult).toMatchObject({ paper: false, pid: 99 });
    expect(mocks.detachRunner).toHaveBeenCalledWith(
      ['--live'],
      '/tmp/mock-live.pid',
    );

    mocks.state.config = migrate({ mode: 'paper', network: 'testnet' });
    const paperFromConfig = await runCommand(
      { detach: true, paper: false },
      { pretty: false },
    );
    expect(paperFromConfig).toMatchObject({ paper: true });
    expect(mocks.detachRunner).toHaveBeenLastCalledWith(
      ['--paper'],
      '/tmp/mock-paper.pid',
    );
  });

  test('paper foreground emits known/unknown/error events, flushes on shutdown, and marks ready', async () => {
    mocks.startPaperEngine.mockImplementationOnce(async (_runner, emit) => {
      await emit('fill', { scope: 'paper:explicit', oid: 1 });
      await emit('error', { message: 'paper-err' });
      await emit('fill', null);
      await emit('non_journal_event', { ok: true });
    });

    const result = await runCommand(
      { paper: false },
      { pretty: false, paper: true },
    );

    expect(result).toMatchObject({ paper: true, existing: false, ready: true });
    expect(mocks.loadAllCommands).toHaveBeenCalledOnce();
    expect(mocks.setActiveRunner).toHaveBeenCalledWith(mocks.state.lastRunner);
    expect(mocks.rpcServer).toHaveBeenCalledOnce();
    expect(mocks.paperEventsAppend).toHaveBeenCalledTimes(3);
    expect(mocks.paperEventsAppend).toHaveBeenNthCalledWith(
      1,
      'fill',
      { scope: 'paper:explicit', oid: 1 },
      { scope: 'paper:explicit' },
    );
    expect(mocks.paperEventsAppend).toHaveBeenNthCalledWith(
      2,
      'error',
      { message: 'paper-err' },
      { scope: 'paper:sess-1' },
    );
    expect(mocks.paperEventsAppend).toHaveBeenNthCalledWith(3, 'fill', null, {
      scope: 'paper:sess-1',
    });
    expect(mocks.state.lastRunner!.logger.log).toHaveBeenCalledWith(
      'error',
      'error',
      { data: { message: 'paper-err' } },
    );
    expect(mocks.state.lastRunner!.logger.log).toHaveBeenCalledWith(
      'info',
      'non_journal_event',
      { data: { ok: true } },
    );
    await mocks.state.lastRunner!.shutdown();
    expect(mocks.paperEventsFlush).toHaveBeenCalledOnce();
  });

  test('paper foreground skips setup when an existing runner is returned', async () => {
    mocks.state.startInfo = {
      existing: true,
      pid: 77,
      startedAt: 500,
      network: 'testnet',
      ready: true,
      token: 'tok-existing',
    };

    const result = await runCommand({}, { pretty: false, paper: true });

    expect(result).toMatchObject({
      paper: true,
      existing: true,
      pid: 77,
      ready: true,
    });
    expect(mocks.setActiveRunner).not.toHaveBeenCalled();
    expect(mocks.startPaperEngine).not.toHaveBeenCalled();
  });

  test('paper foreground shuts down runner if paper engine fails to start', async () => {
    mocks.startPaperEngine.mockRejectedValueOnce(new Error('engine boot fail'));

    await expect(
      runCommand({}, { pretty: false, paper: true }),
    ).rejects.toThrow('engine boot fail');
    expect(mocks.state.lastRunner!.shutdown).toHaveBeenCalledOnce();
    expect(mocks.paperEventsFlush).toHaveBeenCalledOnce();
  });

  test('live foreground emits known/unknown/error events, starts heartbeat, and flushes on shutdown', async () => {
    mocks.startSubscriptions.mockImplementationOnce(async (_runner, emit) => {
      await emit('fill', { oid: 9 });
      await emit('error', { reason: 'ws closed' });
      await emit('non_journal_event', { note: 'ignored' });
      return { state: 'connected' };
    });

    const result = await runCommand({}, { pretty: false, paper: false });

    expect(result).toMatchObject({ paper: false, existing: false, ready: true });
    expect(mocks.setActiveRunner).toHaveBeenCalledWith(mocks.state.lastRunner);
    expect(mocks.startHeartbeat).toHaveBeenCalledWith(mocks.state.lastRunner, {
      state: 'connected',
    });
    expect(mocks.eventsAppend).toHaveBeenCalledTimes(2);
    expect(mocks.eventsAppend).toHaveBeenNthCalledWith(
      1,
      'fill',
      { oid: 9 },
      { scope: 'testnet:0xmaster' },
    );
    expect(mocks.eventsAppend).toHaveBeenNthCalledWith(
      2,
      'error',
      { reason: 'ws closed' },
      { scope: 'testnet:0xmaster' },
    );
    expect(mocks.state.lastRunner!.logger.log).toHaveBeenCalledWith(
      'error',
      'error',
      { data: { reason: 'ws closed' } },
    );
    expect(mocks.state.lastRunner!.logger.log).toHaveBeenCalledWith(
      'info',
      'non_journal_event',
      { data: { note: 'ignored' } },
    );
    await mocks.state.lastRunner!.shutdown();
    expect(mocks.eventsFlush).toHaveBeenCalledOnce();
  });

  test('live foreground skips setup when an existing runner is returned', async () => {
    mocks.state.startInfo = {
      existing: true,
      pid: 88,
      startedAt: 600,
      network: 'testnet',
      ready: true,
      token: 'tok-live-existing',
    };

    const result = await runCommand({}, { pretty: false, paper: false });

    expect(result).toMatchObject({
      paper: false,
      existing: true,
      pid: 88,
      ready: true,
    });
    expect(mocks.setActiveRunner).not.toHaveBeenCalled();
    expect(mocks.startSubscriptions).not.toHaveBeenCalled();
    expect(mocks.startHeartbeat).not.toHaveBeenCalled();
  });

  test('live foreground shuts down runner if subscriptions fail to start', async () => {
    mocks.startSubscriptions.mockRejectedValueOnce(new Error('sub boot fail'));

    await expect(
      runCommand({}, { pretty: false, paper: false }),
    ).rejects.toThrow('sub boot fail');
    expect(mocks.state.lastRunner!.shutdown).toHaveBeenCalledOnce();
    expect(mocks.eventsFlush).toHaveBeenCalledOnce();
  });
});
