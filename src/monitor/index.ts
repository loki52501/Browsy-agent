// CATScan's wiring, in one place for the service and the scripts: the tracer, its recorder, the
// per-trace summaries, the gauges and the clean-up, plus the wrappers put around the model router,
// the browser, the channel and the event log. With MONITOR=off nothing is wrapped and everything
// gets the no-op telemetry.
import { LiveBrowsers } from './liveBrowsers.ts';
import { replayDirOf } from './replays.ts';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import type { BrowserProvider, Channel, EventStore, Inbound, Model, ModelRouter } from '../contracts.ts';
import { createMonitorApi, type MonitorApi } from './http/router.ts';
import { LiveHub } from './liveHub.ts';
import { MetricBuffer } from './metrics.ts';
import { costUsd, pricesFromConfig } from './pricing.ts';
import { Recorder } from './recorder.ts';
import { startRetention, type RetentionDays } from './retention.ts';
import { startSampler } from './sampler.ts';
import { createFileTelemetry } from './store/file.ts';
import type { TelemetryStore } from './store/TelemetryStore.ts';
import { Summarizer, type TaskInfo } from './summary.ts';
import { traceBrowser } from './taps/browser.ts';
import { traceChannel, traceInbound } from './taps/channel.ts';
import { traceModel, traceRouter } from './taps/llm.ts';
import { traceEventStore } from './taps/store.ts';
import type { SpanRecord } from './model.ts';
import type { PriceTable } from './prices.ts';
import { NOOP_TELEMETRY, type Attrs, type Telemetry } from './Telemetry.ts';
import { Tracer, type PayloadMode } from './tracer.ts';

export interface MonitorConfig {
  mode: 'on' | 'off';
  payloads: PayloadMode;
  days: RetentionDays;
}

function days(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** MONITOR=on|off (default on), MONITOR_PAYLOADS=full|summary|off, MONITOR_SPAN_DAYS, MONITOR_PAYLOAD_DAYS, MONITOR_METRIC_DAYS, MONITOR_REPLAY_DAYS (default the span days). */
export function monitorConfig(env: Record<string, string | undefined>): MonitorConfig {
  const payloads = env.MONITOR_PAYLOADS?.trim();
  return {
    mode: env.MONITOR?.trim().toLowerCase() === 'off' ? 'off' : 'on',
    payloads: payloads === 'summary' || payloads === 'off' ? payloads : 'full',
    days: {
      spans: days(env.MONITOR_SPAN_DAYS, 180),
      payloads: days(env.MONITOR_PAYLOAD_DAYS, 14),
      metrics: days(env.MONITOR_METRIC_DAYS, 30),
    },
  };
}

/** The commit the app runs, or its package version when the folder is not a git checkout. Read once at start. */
export function readCodeVersion(cwd: string): string {
  try {
    const hash = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (hash) return hash;
  } catch {
    // Not a git checkout.
  }
  try {
    const pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' ? `v${pkg.version}` : 'unknown';
  } catch {
    return 'unknown';
  }
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson((value as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export interface MonitorOptions {
  env: Record<string, string | undefined>;
  /** Telemetry goes to <dataDir>/monitor unless DATABASE_URL names a Postgres database. */
  dataDir: string;
  codeVersion?: string;
  /** The model settings a trace runs with, read at each trace start. */
  settings?: () => Record<string, unknown>;
  /** The task behind a trace id, for its request, channel and status. */
  taskOf?: (traceId: string) => TaskInfo | null;
  /** A store to use instead of the file or Postgres store (tests). */
  store?: TelemetryStore;
  /** The price table each call is costed by, read at the call, so a changed price applies from the next call. Default: the built-in Anthropic table with MONITOR_PRICES. */
  prices?: () => PriceTable;
}

export interface Monitor {
  readonly mode: 'on' | 'off';
  readonly config: MonitorConfig;
  readonly telemetry: Telemetry;
  /** Where telemetry is kept; null when off. */
  readonly store: TelemetryStore | null;
  router<R extends Pick<ModelRouter, 'complete'>>(inner: R): R;
  /** For a Model that makes its own requests, with no router in between: each call is a model span. */
  model(inner: Model, providerId: string): Model;
  /** `attrs`: what the caller knows of the provider, such as whether proxies are on. */
  browser(inner: BrowserProvider, attrs?: Attrs): BrowserProvider;
  channel(inner: Channel): Channel;
  /** The handler a channel calls for each message, timed as `channel.in` and routed by what it appends to `events`. */
  inbound(handler: (message: Inbound) => Promise<void>, events: EventStore): (message: Inbound) => Promise<void>;
  /** Times the event log's writes (the Store layer). */
  events(inner: EventStore): EventStore;
  /** The read API and live feed, for /monitor/api on the panel. */
  api: MonitorApi;
  /** Calls `listener` with each span as it is recorded. A listener that throws is ignored. Returns an unsubscribe function. */
  onSpan(listener: (span: SpanRecord) => void): () => void;
  /** Writes everything queued: spans, metrics and summaries still waiting. */
  flush(): Promise<void>;
  /** Stops the timers, flushes (at most 2 s) and closes the store. */
  stop(): Promise<void>;
}

const OFF_API: MonitorApi = async (_req, res) => {
  res.writeHead(503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ error: 'CATScan is off (MONITOR=off).' }));
};

export async function createMonitor(opts: MonitorOptions): Promise<Monitor> {
  const config = monitorConfig(opts.env);
  if (config.mode === 'off') {
    return {
      mode: 'off',
      config,
      telemetry: NOOP_TELEMETRY,
      store: null,
      router: (inner) => inner,
      model: (inner) => inner,
      browser: (inner) => inner,
      channel: (inner) => inner,
      inbound: (handler) => handler,
      events: (inner) => inner,
      api: OFF_API,
      onSpan: () => () => undefined,
      flush: async () => undefined,
      stop: async () => undefined,
    };
  }

  const configured = pricesFromConfig(opts.env.MONITOR_PRICES);
  const prices = opts.prices ?? (() => configured);
  const databaseUrl = opts.env.DATABASE_URL?.trim();
  const storeName = opts.store ? 'custom' : databaseUrl ? 'postgres' : 'file';
  // Postgres only when asked for, so its optional driver is loaded only then.
  const store = opts.store ?? (databaseUrl ? await (await import('./store/pg.ts')).createPgTelemetry(databaseUrl) : createFileTelemetry(join(opts.dataDir, 'monitor')));
  // Spans a process that died left open never end; they are closed now as cancelled, so they do not show as running.
  const stale = await store.openSpans().catch(() => []);
  if (stale.length > 0) {
    await store
      .write({ spans: stale.map((s) => ({ ...s, status: 'cancelled' as const, error: 'The process stopped before this ended.' })), payloads: [], metrics: [] })
      .catch(() => undefined);
  }
  const codeVersion = opts.codeVersion ?? readCodeVersion(process.cwd());
  const metrics = new MetricBuffer();
  const hub = new LiveHub();
  /** The browsers open now, for the Trace screen's live view. */
  const liveBrowsers = new LiveBrowsers();
  const startedAt = Date.now();
  metrics.add('monitor.started', 1, 1);
  const listeners = new Set<(span: SpanRecord) => void>();
  const recorder = new Recorder({ write: (batch) => store.write(batch), metrics });
  const summarizer = new Summarizer({
    store,
    flush: () => recorder.flush(),
    taskOf: opts.taskOf,
    onError: () => metrics.add('monitor.summary_errors', 1, 1),
    onSummary: (summary) => hub.traceSummarized(summary),
  });
  const tracer = new Tracer({
    metrics,
    payloads: config.payloads,
    price: (model, tokens, providerId) => {
      const cost = costUsd(model, tokens, prices(), providerId);
      if (cost === null) metrics.add(`monitor.unpriced.${model}`, 1, 1);
      return cost;
    },
    stamp: () => {
      const settings = opts.settings?.() ?? {};
      const settingsHash = createHash('sha256').update(stableJson(settings)).digest('hex').slice(0, 12);
      // The service's machine, for CATScan's lanes: BROWSY_HOST_LABEL (such as "AWS t3.medium"), else the host name.
      return { codeVersion, settingsHash, settings, where: `service:${opts.env.BROWSY_HOST_LABEL || os.hostname()}` };
    },
    sink: (span, payload) => {
      recorder.push({ span, payload });
      summarizer.spanRecorded(span);
      hub.spanEnded(span);
      for (const listener of listeners) {
        try {
          listener(span);
        } catch {
          // A watcher never fails the task whose span this is.
        }
      }
    },
    onStart: (span) => {
      hub.spanStarted(span);
      recorder.pushOpened({ ...span, attrs: { ...span.attrs }, status: 'unknown', durationMs: 0, selfMs: 0 });
    },
    onRootEnd: (traceId) => summarizer.rootEnded(traceId),
  });
  const stopSampler = startSampler(metrics, [
    { name: 'memory.free_mb', read: () => Math.floor(os.freemem() / 2 ** 20) },
    { name: 'monitor.queue', read: () => recorder.queued },
  ]);
  const stopRetention = startRetention(store, config.days, metrics, { dir: replayDirOf(opts.env, opts.dataDir), days: days(opts.env.MONITOR_REPLAY_DAYS, config.days.spans) });

  const flush = async () => {
    await recorder.flush();
    await summarizer.flush();
    await recorder.flush();
  };
  return {
    mode: 'on',
    config,
    telemetry: tracer,
    store,
    router: (inner) => traceRouter(inner, tracer),
    model: (inner, providerId) => traceModel(inner, tracer, providerId),
    browser: (inner, attrs) => traceBrowser(inner, tracer, attrs, { live: liveBrowsers }),
    channel: (inner) => traceChannel(inner, tracer),
    inbound: (handler, events) => traceInbound(handler, tracer, events),
    events: (inner) => traceEventStore(inner, tracer),
    api: createMonitorApi({
      store,
      hub,
      codeVersion,
      startedAt,
      monitor: { mode: 'on', payloads: config.payloads, payloadDays: config.days.payloads, spanDays: config.days.spans, store: storeName },
      models: () => opts.settings?.() ?? {},
      recorder: () => ({ queued: recorder.queued, dropped: recorder.dropped }),
      taskOf: opts.taskOf,
      replayDir: replayDirOf(opts.env, opts.dataDir),
      liveBrowsers,
    }),
    onSpan(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    flush,
    async stop() {
      stopSampler();
      stopRetention();
      await Promise.race([flush(), new Promise((resolve) => setTimeout(resolve, 2_000).unref?.())]);
      await recorder.stop();
      await store.close();
    },
  };
}
