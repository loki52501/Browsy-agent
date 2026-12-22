// The CATScan read API, mounted at /monitor/api on the panel (loopback only, like the panel itself).
// JSON only, plus the live feed as server-sent events. Every endpoint takes ?from=&to= (epoch ms,
// default the last 24 hours); lists page with ?cursor=&limit=. The shapes are in ../api.ts. This shell
// parses the query, reads the store and hands the rows to the pure functions in ../aggregate.ts.
// Ported from CATScan's Express router to node:http, Browsy having no dependencies.
import type { LiveBrowsers } from '../liveBrowsers.ts';
import type { ScreenFrame } from '../../contracts.ts';
import { replayMeta, serveReplay } from '../replays.ts';
import { linksOf } from '../links.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import * as agg from '../aggregate.ts';
import type {
  AgentsResponse,
  AnomaliesResponse,
  ChannelPathsResponse,
  Range,
  SpanDetailResponse,
  SystemResponse,
  ToolSitesResponse,
  TraceDetailResponse,
  TraceSortKey,
  TracesResponse,
} from '../api.ts';
import type { LiveHub, LiveHubEntry } from '../liveHub.ts';
import type { SpanKind, SpanLayer, SpanPayload, SpanRecord, TraceSummary } from '../model.ts';
import type { SummaryQuery, TelemetryStore } from '../store/TelemetryStore.ts';
import { reattachOrphans, summarize, type TaskInfo } from '../summary.ts';

export interface MonitorApiDeps {
  store: TelemetryStore;
  hub: LiveHub;
  codeVersion: string;
  /** When this process started (epoch ms). */
  startedAt: number;
  monitor: SystemResponse['monitor'];
  /** The model per role now. */
  models: () => Record<string, unknown>;
  recorder: () => { queued: number; dropped: number };
  taskOf?: (traceId: string) => TaskInfo | null;
  now?: () => number;
  /** Where browser replay videos are saved; absent: none are served. */
  replayDir?: string;
  /** The browsers open now, for the live view; absent (a viewer over a folder): none. */
  liveBrowsers?: LiveBrowsers;
}

/** Answers one request whose path starts with /monitor/api; `path` is the rest ("/traces"). */
export type MonitorApi = (req: IncomingMessage, res: ServerResponse, path: string, query: URLSearchParams) => Promise<void>;

const DAY = 86_400_000;
/** Rows read for one aggregate: enough for months of one owner's use; a wider range is cut. */
const SPAN_CAP = 200_000;
const SUMMARY_CAP = 20_000;

class BadRequest extends Error {}
class NotFound extends Error {}

type Query = URLSearchParams;
type Handler = (query: Query, params: string[], res: ServerResponse) => Promise<unknown>;

function str(query: Query, name: string): string | undefined {
  const value = query.get(name)?.trim();
  return value ? value : undefined;
}

function num(query: Query, name: string): number | undefined {
  const s = str(query, name);
  if (s === undefined) return undefined;
  const n = Number(s);
  if (!Number.isFinite(n)) throw new BadRequest(`${name} must be a number`);
  return n;
}

/** A query value from a closed set; anything else is refused. */
function oneOf<T extends string>(query: Query, name: string, allowed: readonly T[]): T | undefined {
  const s = str(query, name);
  if (s === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(s)) throw new BadRequest(`${name} is one of ${allowed.join(', ')}`);
  return s as T;
}

const SORT_KEYS = Object.keys({
  startedAt: 0, wallMs: 0, answerMs: 0, costUsd: 0, turns: 0, llmCalls: 0, toolCalls: 0, ownerWaitMs: 0, agents: 0,
} satisfies Record<TraceSortKey, 0>) as TraceSortKey[];
const LAYERS = Object.keys({ channel: 0, ai: 0, tools: 0, store: 0, owner: 0, runner: 0 } satisfies Record<SpanLayer, 0>) as SpanLayer[];

type SummaryFilter = Pick<SummaryQuery, 'status' | 'channel' | 'codeVersion' | 'settingsHash' | 'q'>;

/** GET /traces parsed: what the store answers, what the spans answer, and the order. */
interface TraceListQuery {
  summary: SummaryFilter;
  spans: agg.TraceSpanFilter;
  scripts?: 'with' | 'without';
  sort: TraceSortKey;
  order: 'asc' | 'desc';
}

function traceQueryOf(q: Query): TraceListQuery {
  return {
    summary: { status: str(q, 'status'), channel: str(q, 'channel'), codeVersion: str(q, 'codeVersion'), settingsHash: str(q, 'settingsHash'), q: str(q, 'q') },
    spans: {
      tool: str(q, 'tool'),
      site: str(q, 'site'),
      model: str(q, 'model'),
      role: oneOf(q, 'role', agg.MODEL_ROLES),
      anomaly: str(q, 'anomaly'),
      errorsIn: oneOf(q, 'errorsIn', LAYERS),
    },
    scripts: oneOf(q, 'scripts', ['with', 'without'] as const),
    sort: oneOf(q, 'sort', SORT_KEYS) ?? 'startedAt',
    order: oneOf(q, 'order', ['asc', 'desc'] as const) ?? 'desc',
  };
}

const noSpanFilter = (query: TraceListQuery) => Object.values(query.spans).every((v) => v === undefined);

/** The store pages this query itself: only summary columns, newest first. */
function storeAnswers(query: TraceListQuery): boolean {
  return noSpanFilter(query) && !query.scripts && query.sort === 'startedAt' && query.order === 'desc';
}

function cursorOf(cursor: string | undefined): { at: number; id: string } | null {
  if (!cursor) return null;
  const i = cursor.indexOf('~');
  const at = Number(cursor.slice(0, i));
  if (i <= 0 || !Number.isFinite(at)) throw new BadRequest('bad cursor');
  return { at, id: cursor.slice(i + 1) };
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

export function createMonitorApi(deps: MonitorApiDeps): MonitorApi {
  const { store, hub } = deps;
  const now = deps.now ?? Date.now;
  const routes: Array<{ pattern: RegExp; handler: Handler }> = [];
  const get = (route: string, handler: Handler) => {
    routes.push({ pattern: new RegExp(`^${route.replace(/:[a-z]+/g, '([^/]+)')}$`), handler });
  };

  const rangeOf = (q: Query): Range => {
    const to = num(q, 'to') ?? now();
    const from = num(q, 'from') ?? to - DAY;
    if (from >= to) throw new BadRequest('from must be before to');
    return { from, to };
  };
  const limitOf = (q: Query, fallback = 50): number => Math.min(500, Math.max(1, Math.floor(num(q, 'limit') ?? fallback)));

  const spansIn = (range: Range, kinds?: SpanKind[]) => store.querySpans({ ...range, kinds, limit: SPAN_CAP });
  const summariesIn = async (range: Range, filter: SummaryFilter = {}) => (await store.listSummaries({ ...range, ...filter, limit: SUMMARY_CAP })).items;

  /** Every trace of the range that passes the query's filters, newest first. */
  const tracesMatching = async (range: Range, query: TraceListQuery): Promise<TraceSummary[]> => {
    const summaries = (await summariesIn(range, query.summary)).filter((s) => !query.scripts || (query.scripts === 'with' ? s.scripts > 0 : s.scripts === 0));
    if (noSpanFilter(query) || summaries.length === 0) return summaries;
    // A trace's spans run until it ends, which can be after the range: read up to the last end.
    const to = summaries.reduce((end, s) => Math.max(end, (s.endedAt ?? now()) + 1), range.to);
    const byTrace = new Map<string, SpanRecord[]>();
    for (const span of await store.querySpans({ from: range.from, to, limit: SPAN_CAP })) {
      const list = byTrace.get(span.traceId);
      if (list) list.push(span);
      else byTrace.set(span.traceId, [span]);
    }
    return summaries.filter((s) => agg.traceHasSpans(byTrace.get(s.traceId) ?? [], query.spans));
  };

  get('/overview', async (q) => {
    const range = rangeOf(q);
    const [summaries, spans] = await Promise.all([summariesIn(range), spansIn(range)]);
    return agg.overview({ range, summaries, spans, live: { activeTraceId: hub.activeTraceId() } });
  });

  /** A trace's spans: those finished, and those still running as their start records, timed to now. */
  const spansOf = async (traceId: string): Promise<SpanRecord[]> => {
    const [done, open] = await Promise.all([store.listSpans(traceId), store.openSpans(traceId)]);
    const finished = new Set(done.map((s) => s.spanId));
    const t = now();
    const running = open.filter((s) => !finished.has(s.spanId)).map((s) => ({ ...s, durationMs: Math.max(0, t - s.startedAt), attrs: { ...s.attrs, open: true } }));
    return [...done, ...running];
  };
  /** Requests running now, newest first: their root has started and not ended, so there is no summary yet. */
  const runningIn = async (range: Range): Promise<TraceSummary[]> => {
    const roots = (await store.openSpans()).filter((s) => s.kind === 'task' && s.parentSpanId === null && s.startedAt >= range.from && s.startedAt < range.to);
    const out: TraceSummary[] = [];
    for (const root of roots.sort((a, b) => b.startedAt - a.startedAt)) {
      if (await store.getSummary(root.traceId)) continue;
      const spans = await spansOf(root.traceId);
      out.push({ ...summarize({ traceId: root.traceId, spans, task: deps.taskOf?.(root.traceId) ?? null, now: now() }), status: 'running', endedAt: null });
    }
    return out;
  };

  get('/traces', async (q): Promise<TracesResponse> => {
    const range = rangeOf(q);
    const query = traceQueryOf(q);
    const groupBy = oneOf(q, 'groupBy', ['codeVersion', 'settingsHash'] as const);
    const limit = limitOf(q);
    const cursor = str(q, 'cursor');
    if (storeAnswers(query)) {
      const page = await store.listSummaries({ ...range, ...query.summary, limit, cursor: cursor ?? null });
      // The first page also shows what runs now, before anything else.
      const running = cursor || query.summary.status ? [] : (await runningIn(range)).filter((r) => !page.items.some((s) => s.traceId === r.traceId));
      const shown = running.length > 0 ? { ...page, items: [...running, ...page.items] } : page;
      return groupBy ? { ...shown, groups: agg.traceGroups(await summariesIn(range, query.summary), groupBy) } : shown;
    }
    const matching = await tracesMatching(range, query);
    const page = agg.pageTraces(matching, query.sort, query.order, cursorOf(cursor), limit);
    return groupBy ? { ...page, groups: agg.traceGroups(matching, groupBy) } : page;
  });

  get('/traces/:id', async (_q, [traceId = '']): Promise<TraceDetailResponse> => {
    const spans = reattachOrphans(await spansOf(traceId)).sort((a, b) => a.startedAt - b.startedAt);
    if (spans.length === 0) throw new NotFound('no such trace');
    const rootOpen = spans.some((s) => s.parentSpanId === null && s.attrs.open === true);
    const summary = (await store.getSummary(traceId)) ?? { ...summarize({ traceId, spans, task: deps.taskOf?.(traceId) ?? null, now: now() }), ...(rootOpen ? { status: 'running', endedAt: null } : {}) };
    return { summary, spans, live: hub.isOpen(traceId) || rootOpen, links: linksOf(spans) };
  });

  get('/spans/:id', async (_q, [spanId = '']): Promise<SpanDetailResponse> => {
    const span = (await store.getSpan(spanId)) ?? (await store.openSpans()).find((s) => s.spanId === spanId) ?? null;
    if (!span) throw new NotFound('no such span');
    return { span, payload: span.hasPayload ? await withBlobs(await store.getPayload(span.spanId)) : null };
  });

  get('/models', async (q) => agg.models(await spansIn(rangeOf(q), ['llm', 'turn'])));

  const toolSpans = (q: Query) => spansIn(rangeOf(q), ['tool', 'task', 'turn', 'anomaly', 'wait', 'engine']);
  get('/tools', async (q) => agg.tools(await toolSpans(q)));
  get('/tools/sites', async (q): Promise<ToolSitesResponse> => ({ sites: agg.tools(await toolSpans(q)).sites }));
  get('/agents', async (q): Promise<AgentsResponse> => {
    const t = agg.tools(await spansIn(rangeOf(q), ['task', 'turn', 'wait', 'engine']));
    return { agents: t.agents, waits: t.waits, sessions: t.sessions };
  });
  get('/anomalies', async (q): Promise<AnomaliesResponse> => ({ anomalies: agg.tools(await spansIn(rangeOf(q), ['anomaly'])).anomalies }));

  const channelSpans = (q: Query) => spansIn(rangeOf(q), ['channel.in', 'channel.out']);
  get('/channels', async (q) => agg.channels(await channelSpans(q), await summariesIn(rangeOf(q))));
  get('/channels/paths', async (q): Promise<ChannelPathsResponse> => ({ paths: agg.channels(await channelSpans(q), []).paths }));

  get('/store', async (q) => agg.storeView(await store.listMetrics(rangeOf(q)), await store.stats()));

  get('/system', async (q) => {
    const recorder = deps.recorder();
    return agg.system({
      codeVersion: deps.codeVersion,
      startedAt: deps.startedAt,
      models: deps.models(),
      metrics: await store.listMetrics(rangeOf(q)),
      queues: { telemetry: recorder.queued },
      droppedSinceStart: recorder.dropped,
      monitor: deps.monitor,
    });
  });

  get('/export', async (q, _params, res) => {
    const range = rangeOf(q);
    const what = str(q, 'what') ?? 'traces';
    const format = str(q, 'format') ?? 'csv';
    if (what !== 'traces' && what !== 'spans') throw new BadRequest('what is traces or spans');
    if (format !== 'csv' && format !== 'ndjson') throw new BadRequest('format is csv or ndjson');
    const rows: Array<Record<string, unknown>> = what === 'traces' ? (await tracesMatching(range, traceQueryOf(q))).map(flatSummary) : (await spansIn(range)).map(flatSpan);
    const name = `catscan-${what}-${new Date(range.from).toISOString().slice(0, 10)}.${format}`;
    const body = format === 'ndjson' ? rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '') : toCsv(rows, what === 'traces' ? SUMMARY_COLUMNS : SPAN_COLUMNS);
    res.writeHead(200, {
      'content-type': format === 'ndjson' ? 'application/x-ndjson' : 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="${name}"`,
      'cache-control': 'no-store',
    });
    res.end(body);
    return undefined;
  });

  function live(req: IncomingMessage, res: ServerResponse, q: Query): void {
    const header = req.headers['last-event-id'];
    const since = Number(str(q, 'since') ?? (Array.isArray(header) ? header[0] : header) ?? 0) || 0;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    const send = (entry: LiveHubEntry) => res.write(`id: ${entry.seq}\ndata: ${JSON.stringify(entry.event)}\n\n`);
    // Backlog and subscription in one synchronous step, so no event falls between them.
    for (const entry of hub.backlog(since)) send(entry);
    const unsubscribe = hub.subscribe(send);
    const beat = setInterval(() => res.write(': keep-alive\n\n'), 15_000);
    beat.unref?.();
    req.on('close', () => {
      unsubscribe();
      clearInterval(beat);
    });
  }

  function watchBrowser(req: IncomingMessage, res: ServerResponse, sessionId: string): void {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    const send = (event: unknown) => res.write(`data: ${JSON.stringify(event)}\n\n`);
    // At most a few pictures a second reach a page: the newest one wins.
    let pending: ScreenFrame | null = null;
    let sentAt = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const flush = () => {
      timer = null;
      if (!pending) return;
      sentAt = Date.now();
      send({ type: 'frame', ...pending });
      pending = null;
    };
    const stop = deps.liveBrowsers?.watch(
      sessionId,
      (frame) => {
        pending = frame;
        if (!timer) timer = setTimeout(flush, Math.max(0, 200 - (Date.now() - sentAt)));
      },
      () => {
        send({ type: 'closed' });
        res.end();
      },
    );
    if (!stop) {
      send({ type: 'closed' });
      return void res.end();
    }
    const beat = setInterval(() => res.write(': keep-alive\n\n'), 15_000);
    beat.unref?.();
    req.on('close', () => {
      stop();
      clearInterval(beat);
      if (timer) clearTimeout(timer);
    });
  }

  /** A model call's payload with its shared system prompt and tools put back in. */
  async function withBlobs(payload: SpanPayload | null): Promise<SpanPayload | null> {
    if (!payload || !payload.input || typeof payload.input !== 'object') return payload;
    const input = { ...(payload.input as Record<string, unknown>) };
    for (const [key, value] of Object.entries(input)) {
      const blob = value && typeof value === 'object' ? (value as { blob?: unknown }).blob : undefined;
      if (typeof blob === 'string' && blob.startsWith('sha256:')) input[key] = (await store.getPayload(blob))?.input ?? null;
    }
    return { ...payload, input };
  }

  return async (req, res, path, query) => {
    try {
      if (req.method !== 'GET') return json(res, 405, { error: 'The monitoring API only reads.' });
      if (path === '/live') return live(req, res, query);
      // An open browser's page, live, as pictures over server-sent events: view only.
      const watching = /^\/browsers\/([^/]+)\/live$/.exec(path);
      if (watching) return watchBrowser(req, res, decodeURIComponent(watching[1] ?? ''));
      // A browser session's replay video, and when it starts, for the Trace screen's player.
      const replay = /^\/replays\/([^/]+)(\/meta)?$/.exec(path);
      if (replay) {
        const sessionId = decodeURIComponent(replay[1] ?? '');
        if (!deps.replayDir) return json(res, 404, { error: 'No replay folder is set.' });
        if (replay[2]) {
          const meta = /^[A-Za-z0-9-]{8,80}$/.test(sessionId) ? replayMeta(deps.replayDir, sessionId) : null;
          return meta ? json(res, 200, meta) : json(res, 404, { error: 'No replay saved for this session (yet).' });
        }
        return serveReplay(deps.replayDir, sessionId, req, res);
      }
      for (const { pattern, handler } of routes) {
        const match = pattern.exec(path);
        if (!match) continue;
        const body = await handler(query, match.slice(1).map((p) => decodeURIComponent(p)), res);
        if (body !== undefined && !res.headersSent) json(res, 200, body);
        return;
      }
      json(res, 404, { error: 'Not found.' });
    } catch (err) {
      if (res.headersSent) return void res.end();
      if (err instanceof BadRequest) json(res, 400, { error: err.message });
      else if (err instanceof NotFound) json(res, 404, { error: err.message });
      else json(res, 500, { error: 'internal error' });
    }
  };
}

const SUMMARY_COLUMNS = [
  'traceId', 'taskId', 'channel', 'goal', 'status', 'startedAt', 'endedAt', 'wallMs', 'workMs', 'queueMs', 'firstUpdateMs', 'answerMs',
  'ownerWaitMs', 'layer.channel', 'layer.ai', 'layer.tools', 'layer.store', 'layer.owner', 'layer.runner', 'llmCalls', 'toolCalls',
  'toolErrors', 'tokens.input', 'tokens.output', 'tokens.cacheRead', 'tokens.cacheWrite', 'costUsd', 'afterAnswerCostUsd', 'turns',
  'agents', 'scripts', 'anomalies', 'waits', 'codeVersion', 'settingsHash',
];

const SPAN_COLUMNS = [
  'spanId', 'traceId', 'parentSpanId', 'kind', 'layer', 'name', 'agent', 'phase', 'status', 'error', 'startedAt', 'durationMs', 'selfMs',
  'model', 'tokens.input', 'tokens.output', 'tokens.cacheRead', 'tokens.cacheWrite', 'costUsd', 'site', 'attrs',
];

function flatSummary(s: TraceSummary): Record<string, unknown> {
  return {
    ...Object.fromEntries(SUMMARY_COLUMNS.filter((c) => !c.includes('.')).map((c) => [c, (s as unknown as Record<string, unknown>)[c]])),
    startedAt: new Date(s.startedAt).toISOString(),
    endedAt: s.endedAt === null ? null : new Date(s.endedAt).toISOString(),
    ...Object.fromEntries(Object.entries(s.layerMs).map(([k, v]) => [`layer.${k}`, v])),
    ...Object.fromEntries(Object.entries(s.tokens).map(([k, v]) => [`tokens.${k}`, v])),
  };
}

function flatSpan(s: SpanRecord): Record<string, unknown> {
  return {
    ...Object.fromEntries(SPAN_COLUMNS.filter((c) => !c.includes('.') && c !== 'attrs').map((c) => [c, (s as unknown as Record<string, unknown>)[c]])),
    startedAt: new Date(s.startedAt).toISOString(),
    'tokens.input': s.tokens?.input ?? null,
    'tokens.output': s.tokens?.output ?? null,
    'tokens.cacheRead': s.tokens?.cacheRead ?? null,
    'tokens.cacheWrite': s.tokens?.cacheWrite ?? null,
    attrs: s.attrs,
  };
}

/** RFC 4180 CSV; nested values as JSON; a cell a spreadsheet would run as a formula is quoted as text. */
export function toCsv(rows: Array<Record<string, unknown>>, columns: string[]): string {
  const cell = (value: unknown): string => {
    if (value === null || value === undefined) return '';
    let text = typeof value === 'object' ? JSON.stringify(value) : String(value);
    if (/^[=+\-@\t\r]/.test(text) && typeof value === 'string') text = `'${text}`;
    return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  return [columns.join(','), ...rows.map((r) => columns.map((c) => cell(r[c])).join(','))].join('\r\n') + '\r\n';
}
