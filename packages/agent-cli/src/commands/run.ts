import { executionScope } from '../core/operations.js';
import {
  events,
  eventTypes,
  paperEvents,
  type EventType,
} from '../runner/events.js';
import { z } from 'zod';
import { register } from '../core/router.js';
import { commandConfig } from './read.js';
import { paperDir } from '../core/mode.js';
import {
  Runner,
  detachRunner,
  runnerPidPath,
  setActiveRunner,
} from '../runner/lifecycle.js';

const EVENT_TYPE_SET = new Set<string>(eventTypes);

register('run', {
  description: 'Start persistent signing runner (foreground or detach)',
  schema: z.object({
    detach: z.boolean().default(false),
    daemon: z.boolean().default(false),
    paper: z.boolean().default(false),
  }),
  execute: async (input, context) => {
    const config = await commandConfig(context);
    const paper =
      context.paper ?? (input.paper === true || config.mode === 'paper');
    config.mode = paper ? 'paper' : 'live';
    if (input.detach || input.daemon)
      return {
        paper,
        ...(await detachRunner(
          [
            ...(context.configPath ? ['--config', context.configPath] : []),
            ...(context.network ? ['--network', context.network] : []),
            ...(paper ? ['--paper'] : ['--live']),
          ],
          runnerPidPath(paper ? 'paper' : 'live'),
        )),
      };
    const [{ rpcServer }, { loadAllCommands }] = await Promise.all([
      import('../runner/rpc.js'),
      import('./manifest.js'),
    ]);
    await loadAllCommands();
    if (paper) {
      const runner = new Runner(config, paperDir());
      const info = await runner.start(async () => undefined as never);
      if (!info.existing) {
        setActiveRunner(runner);
        runner.signals();
        runner.onShutdown(() => paperEvents.flush());
        try {
          const [{ startPaperEngine }] = await Promise.all([
            import('../paper/engine.js'),
            rpcServer(runner, context),
          ]);
          await startPaperEngine(runner, async (type, data) => {
            if (EVENT_TYPE_SET.has(type))
              await paperEvents.append(type as EventType, data, {
                scope:
                  typeof (data as { scope?: unknown })?.scope === 'string'
                    ? (data as { scope: string }).scope
                    : await executionScope(config),
              });
            runner.logger.log(type === 'error' ? 'error' : 'info', type, {
              data,
            });
          });
          await runner.markReady();
        } catch (error) {
          await runner.shutdown();
          throw error;
        }
      }
      return {
        paper: true,
        ...info,
        ready: info.existing ? info.ready : runner.info.ready,
      };
    }
    const runner = new Runner(config);
    const info = await runner.start();
    if (!info.existing) {
      setActiveRunner(runner);
      runner.signals();
      runner.onShutdown(() => events.flush());
      try {
        const [{ startSubscriptions }, { startHeartbeat }] = await Promise.all([
          import('../runner/subscriptions.js'),
          import('../runner/health.js'),
          rpcServer(runner, context),
        ]);
        const liveScope = await executionScope(config);
        const subscriptions = await startSubscriptions(
          runner,
          async (type, data) => {
            if (EVENT_TYPE_SET.has(type))
              await events.append(type as EventType, data, {
                scope: liveScope,
              });
            runner.logger.log(type === 'error' ? 'error' : 'info', type, {
              data,
            });
          },
        );
        startHeartbeat(runner, subscriptions);
        await runner.markReady();
      } catch (error) {
        await runner.shutdown();
        throw error;
      }
    }
    return {
      paper: false,
      ...info,
      ready: info.existing ? info.ready : runner.info.ready,
    };
  },
});
