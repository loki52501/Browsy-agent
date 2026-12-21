import { join } from 'node:path';
import { runTask } from './agent/loop.ts';
import { localChrome } from './browser/local.ts';
import { notteBrowser } from './browser/notte.ts';
import { createTelegramChannel } from './channels/telegram.ts';
import { readConfig } from './config.ts';
import type { EventStore, Inbound, TaskId } from './contracts.ts';
import { createGateway } from './gateway.ts';
import { createRouter, endpointsFromEnv, modelJudge } from './models/router.ts';
import { createMonitor } from './monitor/index.ts';
import { startPanel } from './panel/server.ts';
import { createRunner } from './runner.ts';
import { openStore } from './store.ts';

export type Service = {
  panelUrl: string;
  store: EventStore;
  /** Resolves when no task is running. */
  idle(): Promise<void>;
  stop(): Promise<void>;
};

/** Wires every part from environment values. The only place that knows all of them. */
export async function startService(env: Record<string, string | undefined>, log: (line: string) => void = console.log): Promise<Service> {
  const endpoints = endpointsFromEnv(env);
  const models = createRouter(endpoints);
  const config = readConfig(env, models.endpoints());

  const eventLog = openStore({ file: join(config.dataDir, 'events.jsonl'), defaults: config.defaults });
  // CATScan: one trace per request, made of spans. MONITOR=off leaves every part as it is.
  const monitor = await createMonitor({
    env,
    dataDir: config.dataDir,
    settings: () => ({ ...eventLog.state().models }),
    taskOf: (traceId) => {
      const task = eventLog.state().tasks.get(traceId as TaskId);
      return task ? { id: task.id, request: task.request, channel: task.channel.kind, status: task.status, createdAt: task.createdAt } : null;
    },
  });
  const store = monitor.events(eventLog);
  const router = monitor.router(models);
  const browser =
    config.browser.kind === 'notte'
      ? monitor.browser(notteBrowser({ apiKey: config.browser.apiKey, proxies: false, onSession: (sessionId) => monitor.telemetry.annotate({ sessionId }) }), { proxies: false })
      : monitor.browser(localChrome({ headless: config.browser.headless }), { headless: config.browser.headless });
  const runner = createRunner({ store, router, browser, runTask, maxSteps: config.maxSteps, telemetry: monitor.telemetry });
  runner.recover();

  const channel = monitor.channel(
    createTelegramChannel({
      token: config.telegramToken,
      baseUrl: config.telegramBaseUrl,
      allowedChatIds: config.allowedChatIds.length > 0 ? config.allowedChatIds : undefined,
    }),
  );
  const judge = modelJudge((req) => router.complete(store.state().models.judge, req));
  const gateway = createGateway({ store, channel, control: runner, judge, router });
  const panel = await startPanel({ store, control: runner, router, port: config.panelPort, monitor: monitor.api });

  const paired = config.allowedChatIds.length > 0;
  const pairingReply = async (message: Inbound): Promise<void> => {
    const chatId = message.channel.chatId;
    await channel.send(message.channel, `Your chat id is ${chatId}. Put TELEGRAM_ALLOWED_CHAT_IDS=${chatId} in .env and restart Browsy. Until then I take no tasks.`);
  };
  const abort = new AbortController();
  const listening = channel.run(monitor.inbound(paired ? gateway.handle : pairingReply, store), abort.signal);

  const chosen = store.state().models;
  log(`Browsy is running. Panel: ${panel.url}`);
  log(`Browser: ${browser.name}. Lead model: ${chosen.lead.endpoint}:${chosen.lead.model}. Judge model: ${chosen.judge.endpoint}:${chosen.judge.model}.`);
  log(paired ? 'Telegram: listening.' : 'Telegram: pairing mode. Message the bot to get your chat id.');
  log(monitor.mode === 'on' ? `Monitoring: on. Read it at ${panel.url}/monitor/api or with: node scripts/monitor-report.ts last` : 'Monitoring: off (MONITOR=off).');

  return {
    panelUrl: panel.url,
    store,
    idle: () => runner.idle(),
    async stop() {
      for (const task of store.state().tasks.values()) runner.stop(task.id);
      await runner.idle();
      abort.abort();
      await listening;
      gateway.dispose();
      await panel.close();
      await monitor.stop();
    },
  };
}
