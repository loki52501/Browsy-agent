// The numbers behind each CATScan screen, computed from spans, trace summaries and metric points of a
// time range. Pure functions: the router reads the store and hands the rows in. Ported from CATScan;
// Browsy's tools screen counts agents, anomalies, waits and browser sessions instead of helpers,
// gate decisions, approvals and seek.
import type {
  Bucket,
  ChannelsResponse,
  LayerCard,
  Latency,
  ModelRow,
  ModelsResponse,
  OverviewResponse,
  Page,
  Range,
  StoreResponse,
  SystemResponse,
  ToolsResponse,
  TraceSortKey,
  TracesResponse,
} from './api.ts';
import { AGENT_ROLES, SPAN_KINDS, type AgentRole, type LayerTimes, type MetricPoint, type SpanLayer, type SpanRecord, type SpanTokens, type TraceSummary } from './model.ts';
import type { TelemetryStats } from './store/TelemetryStore.ts';

const HOUR = 3600_000;
const DAY = 24 * HOUR;

/** Which model role a call was for: the judge's forced tools, otherwise the agent loop (lead). */
export const ROLE_OF_PURPOSE: Readonly<Record<string, string>> = { pick_task: 'judge', name_task: 'judge', split_tasks: 'judge', loop: 'lead', 'loop.final': 'lead' };
export const MODEL_ROLES = ['lead', 'judge'] as const;

export function latency(values: number[]): Latency {
  if (values.length === 0) return { count: 0, p50: 0, p95: 0, max: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))] ?? 0;
  return { count: sorted.length, p50: at(0.5), p95: at(0.95), max: sorted.at(-1) ?? 0 };
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

function groupBy<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    const list = out.get(k);
    if (list) list.push(item);
    else out.set(k, [item]);
  }
  return out;
}

function countBy<T>(items: T[], key: (item: T) => string | null | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const item of items) {
    const k = key(item);
    if (k) out[k] = (out[k] ?? 0) + 1;
  }
  return out;
}

export function roleOf(span: SpanRecord): string {
  return ROLE_OF_PURPOSE[span.name] ?? span.name;
}

/** The agent role behind each span, from the task spans in the same set (an agent's task span names its role). */
export function agentRoles(spans: SpanRecord[]): (span: SpanRecord) => AgentRole {
  const roles = new Map<string, AgentRole>();
  for (const s of spans) {
    if (s.kind !== 'task') continue;
    const role = AGENT_ROLES.find((r) => r === s.attrs.role);
    if (role) roles.set(`${s.traceId}\u0000${s.agent}`, role);
  }
  return (span) => roles.get(`${span.traceId}\u0000${span.agent}`) ?? 'orchestrator';
}

/** Filters of the Traces list that a trace's spans answer. */
export interface TraceSpanFilter {
  tool?: string;
  site?: string;
  model?: string;
  role?: string;
  anomaly?: string;
  errorsIn?: SpanLayer;
}

/** Does one trace's spans hold everything the filter asks for? Model and role must be on the same call. */
export function traceHasSpans(spans: SpanRecord[], f: TraceSpanFilter): boolean {
  const call = (s: SpanRecord) => s.kind === 'llm' && (!f.model || s.model === f.model) && (!f.role || roleOf(s) === f.role);
  return (
    (!f.tool || spans.some((s) => s.kind === 'tool' && s.name === f.tool)) &&
    (!f.site || spans.some((s) => s.site === f.site)) &&
    (!(f.model || f.role) || spans.some(call)) &&
    (!f.anomaly || spans.some((s) => s.kind === 'anomaly' && s.name === f.anomaly)) &&
    (!f.errorsIn || spans.some((s) => s.layer === f.errorsIn && s.status === 'error'))
  );
}

/** Where a trace sits in a sorted list: its sort value (a null answer counts as -1), then its id. */
function sortPosition(t: TraceSummary, key: TraceSortKey): { at: number; id: string } {
  return { at: t[key] ?? -1, id: t.traceId };
}

/**
 * One page of `traces` sorted by `key`, after `cursor` (the `at~id` of the last row of the previous
 * page). The cursor is a position, not an offset, so a trace added meanwhile does not shift pages.
 */
export function pageTraces(
  traces: TraceSummary[],
  key: TraceSortKey,
  order: 'asc' | 'desc',
  cursor: { at: number; id: string } | null,
  limit: number,
): Page<TraceSummary> {
  const dir = order === 'asc' ? 1 : -1;
  const compare = (a: { at: number; id: string }, b: { at: number; id: string }) => dir * (a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const sorted = [...traces].sort((a, b) => compare(sortPosition(a, key), sortPosition(b, key)));
  const after = cursor ? sorted.filter((t) => compare(sortPosition(t, key), cursor) > 0) : sorted;
  const items = after.slice(0, limit);
  const last = items.at(-1);
  const end = last && sortPosition(last, key);
  return { items, nextCursor: after.length > limit && end ? `${end.at}~${end.id}` : null };
}

function tokensOf(spans: SpanRecord[]): SpanTokens {
  return {
    input: sum(spans.map((s) => s.tokens?.input ?? 0)),
    output: sum(spans.map((s) => s.tokens?.output ?? 0)),
    cacheRead: sum(spans.map((s) => s.tokens?.cacheRead ?? 0)),
    cacheWrite: sum(spans.map((s) => s.tokens?.cacheWrite ?? 0)),
  };
}

/** Cache read tokens over all input tokens (fresh + cache read + cache write). */
export function cacheHitRate(spans: SpanRecord[]): number {
  const t = tokensOf(spans);
  const all = t.input + t.cacheRead + t.cacheWrite;
  return all > 0 ? t.cacheRead / all : 0;
}

/** Buckets of an hour for a range up to two days, of a day beyond. */
function bucketSize(range: Range): number {
  return range.to - range.from <= 2 * DAY ? HOUR : DAY;
}

function buckets<T>(range: Range, size: number, items: T[], at: (item: T) => number, value: (group: T[]) => number): Bucket[] {
  const start = Math.floor(range.from / size) * size;
  const out: Bucket[] = [];
  for (let t = start; t < range.to; t += size) out.push({ t, value: 0 });
  for (const [k, group] of groupBy(items, (i) => String(Math.floor(at(i) / size) * size))) {
    const b = out.find((x) => x.t === Number(k));
    if (b) b.value = value(group);
  }
  return out;
}

function layerOfSpans(spans: SpanRecord[], layer: LayerCard['layer']): SpanRecord[] {
  if (layer === 'ai') return spans.filter((s) => s.kind === 'llm');
  if (layer === 'tools') return spans.filter((s) => s.kind === 'tool');
  if (layer === 'channel') return spans.filter((s) => SPAN_KINDS[s.kind] === 'channel');
  return [];
}

export function sumLayers(summaries: TraceSummary[]): LayerTimes {
  const out: LayerTimes = { channel: 0, ai: 0, tools: 0, store: 0, owner: 0, runner: 0 };
  for (const s of summaries) for (const k of Object.keys(out) as Array<keyof LayerTimes>) out[k] += s.layerMs[k] ?? 0;
  return out;
}

export function overview(input: { range: Range; summaries: TraceSummary[]; spans: SpanRecord[]; live: OverviewResponse['live'] }): OverviewResponse {
  const { range, summaries, spans } = input;
  const llm = spans.filter((s) => s.kind === 'llm');
  const layerMs = sumLayers(summaries);
  const work = sum(Object.values(layerMs));
  const cost = sum(summaries.map((s) => s.costUsd + s.afterAnswerCostUsd));
  const layers: LayerCard[] = (['channel', 'ai', 'tools', 'store'] as const).map((layer) => {
    const ofLayer = layerOfSpans(spans, layer);
    return {
      layer,
      calls: layer === 'store' ? sum(spans.map((s) => Number(s.attrs.storeCalls ?? 0))) : ofLayer.length,
      shareOfTime: work > 0 ? layerMs[layer] / work : 0,
      errors: ofLayer.filter((s) => s.status === 'error').length,
      latency: latency(ofLayer.map((s) => s.durationMs)),
      costUsd: layer === 'ai' ? sum(llm.map((s) => s.costUsd ?? 0)) : 0,
    };
  });
  const size = bucketSize(range);
  const answered = summaries.filter((s): s is TraceSummary & { answerMs: number } => s.answerMs !== null);
  const roles = [...groupBy(llm, roleOf).entries()];
  const tools = spans.filter((s) => s.kind === 'tool');
  const trouble = groupBy(
    spans.filter((s) => s.site && (s.kind === 'anomaly' || (s.kind === 'tool' && s.status === 'error'))),
    (s) => s.site ?? '',
  );
  return {
    range,
    requests: summaries.length,
    doneRate: summaries.length ? summaries.filter((s) => s.status === 'done').length / summaries.length : 0,
    answer: latency(answered.map((s) => s.answerMs)),
    firstUpdate: latency(summaries.flatMap((s) => (s.firstUpdateMs === null ? [] : [s.firstUpdateMs]))),
    costUsd: cost,
    costPerRequest: summaries.length ? cost / summaries.length : 0,
    afterAnswerCostUsd: sum(summaries.map((s) => s.afterAnswerCostUsd)),
    cacheHitRate: cacheHitRate(llm),
    layers,
    layerMs,
    ownerWaitMs: sum(summaries.map((s) => s.ownerWaitMs)),
    series: {
      answerP50: buckets(range, size, answered, (s) => s.startedAt, (g) => latency(g.map((s) => s.answerMs)).p50),
      answerP95: buckets(range, size, answered, (s) => s.startedAt, (g) => latency(g.map((s) => s.answerMs)).p95),
      costByRole: roles.map(([role, group]) => ({ role, buckets: buckets(range, DAY, group, (s) => s.startedAt, (g) => sum(g.map((s) => s.costUsd ?? 0))) })),
      requests: buckets(range, size, summaries, (s) => s.startedAt, (g) => g.length),
    },
    slowestTools: [...groupBy(tools, (s) => s.name).entries()]
      .map(([name, group]) => ({ name, p95: latency(group.map((s) => s.durationMs)).p95, calls: group.length }))
      .sort((a, b) => b.p95 - a.p95)
      .slice(0, 5),
    costliestRoles: roles
      .map(([role, group]) => ({ role, costUsd: sum(group.map((s) => s.costUsd ?? 0)), calls: group.length }))
      .sort((a, b) => b.costUsd - a.costUsd),
    troubleSites: [...trouble.entries()]
      .map(([site, group]) => ({ site, anomalies: group.filter((s) => s.kind === 'anomaly').length, toolErrors: group.filter((s) => s.kind === 'tool').length }))
      .sort((a, b) => b.anomalies + b.toolErrors - (a.anomalies + a.toolErrors))
      .slice(0, 10),
    live: input.live,
  };
}

export function traceGroups(summaries: TraceSummary[], by: 'codeVersion' | 'settingsHash'): NonNullable<TracesResponse['groups']> {
  return [...groupBy(summaries, (s) => s[by] || '-').entries()].map(([key, group]) => ({
    key,
    requests: group.length,
    answer: latency(group.flatMap((s) => (s.answerMs === null ? [] : [s.answerMs]))),
    costPerRequest: sum(group.map((s) => s.costUsd + s.afterAnswerCostUsd)) / group.length,
    doneRate: group.filter((s) => s.status === 'done').length / group.length,
  }));
}

export function models(spans: SpanRecord[]): ModelsResponse {
  const llm = spans.filter((s) => s.kind === 'llm');
  const rows: ModelRow[] = [...groupBy(llm, (s) => `${roleOf(s)}\u0000${s.model ?? 'unknown'}`).values()].flatMap((group) => {
    const first = group[0];
    if (!first) return [];
    return [
      {
        role: roleOf(first),
        providerId: group.find((s) => s.providerId)?.providerId ?? null,
        model: first.model ?? 'unknown',
        calls: group.length,
        errors: group.filter((s) => s.status === 'error').length,
        tokens: tokensOf(group),
        costUsd: sum(group.map((s) => s.costUsd ?? 0)),
        latency: latency(group.map((s) => s.durationMs)),
        stopReasons: countBy(group, (s) => (typeof s.attrs.stop === 'string' ? s.attrs.stop : null)),
        cacheHitRate: cacheHitRate(group),
      },
    ];
  });
  const turnOf = new Map(spans.filter((s) => s.kind === 'turn').map((s) => [s.spanId, Number(s.attrs.turn)]));
  const promptTokens = (s: SpanRecord) => (s.tokens ? s.tokens.input + s.tokens.cacheRead + s.tokens.cacheWrite : 0);
  const loops = llm.filter((s) => roleOf(s) === 'lead' && s.tokens && s.parentSpanId && turnOf.has(s.parentSpanId));
  const inputByTurn = [...groupBy(loops, (s) => String(turnOf.get(s.parentSpanId ?? '')))]
    .map(([turn, group]) => {
      const l = latency(group.map(promptTokens));
      return { turn: Number(turn), p50: l.p50, p95: l.p95 };
    })
    .sort((a, b) => a.turn - b.turn);
  return {
    rows: rows.sort((a, b) => b.costUsd - a.costUsd),
    inputByTurn,
    largest: [...llm].sort((a, b) => promptTokens(b) - promptTokens(a)).slice(0, 10),
    slowest: [...llm].sort((a, b) => b.durationMs - a.durationMs).slice(0, 10),
  };
}

export function tools(spans: SpanRecord[]): ToolsResponse {
  const roleOfAgent = agentRoles(spans);
  const toolSpans = spans.filter((s) => s.kind === 'tool');
  const toolSelf = sum(toolSpans.map((s) => s.selfMs));
  const anomalies = spans.filter((s) => s.kind === 'anomaly');
  const agents = spans.filter((s) => s.kind === 'task');
  const turnsOf = countBy(spans.filter((s) => s.kind === 'turn'), (s) => `${s.traceId}\u0000${s.agent}`);
  const waits = spans.filter((s) => s.kind === 'wait');
  const opens = spans.filter((s) => s.kind === 'engine' && s.name === 'open');
  const sites = new Set([...toolSpans, ...anomalies].map((s) => s.site).filter((s): s is string => Boolean(s)));
  return {
    tools: [...groupBy(toolSpans, (s) => `${s.name}\u0000${roleOfAgent(s)}`).values()].flatMap((group) => {
      const first = group[0];
      if (!first) return [];
      return [
        {
          name: first.name,
          role: roleOfAgent(first),
          calls: group.length,
          errors: group.filter((s) => s.status === 'error').length,
          latency: latency(group.map((s) => s.durationMs)),
          shareOfTime: toolSelf > 0 ? sum(group.map((s) => s.selfMs)) / toolSelf : 0,
          effects: countBy(group, (s) => (typeof s.attrs.effect === 'string' ? s.attrs.effect : null)),
        },
      ];
    }),
    anomalies: [...groupBy(anomalies, (s) => `${s.name}\u0000${String(s.attrs.severity)}\u0000${String(s.attrs.remedy)}`).values()].flatMap((group) => {
      const first = group[0];
      return first ? [{ type: first.name, severity: String(first.attrs.severity ?? ''), remedy: String(first.attrs.remedy ?? ''), count: group.length }] : [];
    }),
    agents: {
      count: agents.length,
      byRole: countBy(agents, (s) => String(s.attrs.role ?? 'orchestrator')),
      byOutcome: countBy(agents, (s) => String(s.attrs.outcome ?? s.status)),
      duration: latency(agents.map((s) => s.durationMs)),
      turns: latency(agents.map((s) => turnsOf[`${s.traceId}\u0000${s.agent}`] ?? 0)),
    },
    waits: { count: waits.length, wait: latency(waits.map((s) => s.durationMs)) },
    sessions: { count: opens.length, byProvider: countBy(opens, (s) => String(s.attrs.provider ?? 'unknown')), open: latency(opens.map((s) => s.durationMs)) },
    sites: [...sites]
      .map((site) => {
        const here = toolSpans.filter((s) => s.site === site);
        return {
          site,
          actions: here.length,
          act: latency(here.map((s) => s.durationMs)),
          errors: here.filter((s) => s.status === 'error').length,
          anomalies: anomalies.filter((s) => s.site === site).length,
        };
      })
      .sort((a, b) => b.actions + b.anomalies - (a.actions + a.anomalies)),
  };
}

export function channels(spans: SpanRecord[], summaries: TraceSummary[]): ChannelsResponse {
  const ins = spans.filter((s) => s.kind === 'channel.in' && typeof s.attrs.channel === 'string');
  const outs = spans.filter((s) => s.kind === 'channel.out' && s.name === 'send');
  const channelOf = (s: SpanRecord): string => String(s.attrs.channel ?? 'unknown');
  const names = new Set<string>([...ins.map(channelOf), ...outs.map(channelOf), ...summaries.flatMap((s) => (s.channel === null ? [] : [s.channel]))]);
  const byTrace = groupBy(spans.filter((s) => s.kind === 'channel.in' || s.kind === 'channel.out'), (s) => s.traceId);
  const paths = new Map<string, { from: string; routing: string; to: string[]; count: number }>();
  for (const group of byTrace.values()) {
    const first = group.filter((s) => s.kind === 'channel.in' && typeof s.attrs.channel === 'string').sort((a, b) => a.startedAt - b.startedAt)[0];
    if (!first) continue;
    const to = [...new Set(group.filter((s) => s.kind === 'channel.out' && s.name === 'send' && s.status === 'ok').map(channelOf))].sort();
    const routing = String(first.attrs.routing ?? 'unknown');
    const key = `${channelOf(first)}|${routing}|${to.join(',')}`;
    const p = paths.get(key) ?? { from: channelOf(first), routing, to, count: 0 };
    p.count += 1;
    paths.set(key, p);
  }
  return {
    channels: [...names].map((channel) => {
      const inbound = ins.filter((s) => channelOf(s) === channel);
      const outbound = outs.filter((s) => channelOf(s) === channel);
      const mine = summaries.filter((s) => s.channel === channel);
      return {
        channel,
        inbound: inbound.length,
        routing: countBy(inbound, (s) => String(s.attrs.routing ?? 'unknown')),
        queue: latency(mine.map((s) => s.queueMs)),
        firstUpdate: latency(mine.flatMap((s) => (s.firstUpdateMs === null ? [] : [s.firstUpdateMs]))),
        answer: latency(mine.flatMap((s) => (s.answerMs === null ? [] : [s.answerMs]))),
        outbound: outbound.length,
        failed: outbound.filter((s) => s.status === 'error').length,
        delivery: latency(outbound.map((s) => s.durationMs)),
      };
    }),
    paths: [...paths.values()].sort((a, b) => b.count - a.count),
  };
}

/** Per-minute totals of one name, averaged per minute (the samples behind a store method's latency). */
function perMinuteMeans(points: MetricPoint[]): number[] {
  return points.filter((p) => p.count > 0).map((p) => p.value / p.count);
}

export function storeView(metrics: MetricPoint[], stats: TelemetryStats): StoreResponse {
  const methods = groupBy(metrics.filter((p) => p.name.startsWith('store.')), (p) => p.name.slice('store.'.length));
  const cleanups = metrics.filter((p) => p.name.startsWith('telemetry.cleanup.'));
  return {
    methods: [...methods.entries()]
      .map(([method, points]) => ({
        method,
        calls: sum(points.map((p) => p.count)),
        // Per-minute means: the store keeps sums per minute, not each call.
        latency: { ...latency(perMinuteMeans(points)), count: sum(points.map((p) => p.count)) },
        totalMs: sum(points.map((p) => p.value)),
      }))
      .sort((a, b) => b.totalMs - a.totalMs),
    telemetry: {
      spans: stats.spans,
      payloads: stats.payloads,
      summaries: stats.summaries,
      bytes: stats.bytes,
      oldest: stats.oldestSpan,
      lastCleanup: cleanups.length ? Math.max(...cleanups.map((p) => p.minute)) : null,
    },
  };
}

export function system(input: {
  codeVersion: string;
  startedAt: number;
  models: Record<string, unknown>;
  metrics: MetricPoint[];
  queues: SystemResponse['queues'];
  droppedSinceStart: number;
  monitor: SystemResponse['monitor'];
}): SystemResponse {
  const { metrics } = input;
  const named = (name: string) => metrics.filter((p) => p.name === name).sort((a, b) => a.minute - b.minute);
  return {
    codeVersion: input.codeVersion,
    startedAt: input.startedAt,
    restarts: Math.max(0, sum(named('monitor.started').map((p) => p.count)) - 1),
    models: input.models,
    memory: { freeMb: named('memory.free_mb').map((p) => ({ t: p.minute, value: p.count ? p.value / p.count : 0 })) },
    queues: input.queues,
    droppedSpans: Math.max(input.droppedSinceStart, sum(named('monitor.dropped_spans').map((p) => p.value))),
    missingPrices: [...new Set(metrics.filter((p) => p.name.startsWith('monitor.unpriced.')).map((p) => p.name.slice('monitor.unpriced.'.length)))],
    monitor: input.monitor,
  };
}
