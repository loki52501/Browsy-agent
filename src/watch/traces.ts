// CATScan as a TraceSource: a finished run read back from the telemetry store, in the shapes the
// read API serves. Also the one place a run is cut into its agents, for the monitor, the fixer and
// the tool smith.
import type { Flag, TaskId, TraceFilter, TraceSource } from '../contracts.ts';
import type { SpanPayload, SpanRecord, TraceSummary } from '../monitor/model.ts';
import type { TelemetryStore } from '../monitor/store/TelemetryStore.ts';
import { reattachOrphans, summarize } from '../monitor/summary.ts';

/** One request's trace: its totals and every span, oldest first. */
export type Run = { summary: TraceSummary; spans: SpanRecord[] };

export interface CatscanTraces extends TraceSource {
  readonly kind: 'catscan';
  /** A task's trace id is its task id. Null when nothing was recorded for it. */
  getTrace(task: TaskId): Promise<Run | null>;
  getPayload(span: string): Promise<SpanPayload | null>;
  /** Newest first. `site` keeps traces with a span on that hostname. */
  search(filter: TraceFilter): Promise<TraceSummary[]>;
}

const SEARCH_LIMIT = 50;
const PAGE = 200;

export function catscanTraces(store: TelemetryStore, opts: { now?: () => number } = {}): CatscanTraces {
  const now = opts.now ?? Date.now;
  return {
    kind: 'catscan',
    async getTrace(task) {
      const spans = reattachOrphans(await store.listSpans(task)).sort((a, b) => a.startedAt - b.startedAt);
      if (spans.length === 0) return null;
      const summary = (await store.getSummary(task)) ?? summarize({ traceId: task, spans, task: null, now: now() });
      return { summary, spans };
    },
    getPayload: (span) => store.getPayload(span),
    async search(filter) {
      const limit = filter.limit ?? SEARCH_LIMIT;
      const found: TraceSummary[] = [];
      let cursor: string | null = null;
      do {
        const page = await store.listSummaries({ from: filter.since ?? 0, to: now() + 1, status: filter.status, limit: PAGE, cursor });
        for (const summary of page.items) {
          if (found.length >= limit) break;
          if (filter.site && !(await store.listSpans(summary.traceId)).some((s) => s.site === filter.site)) continue;
          found.push(summary);
        }
        cursor = page.nextCursor;
      } while (cursor && found.length < limit);
      return found;
    },
    // CATScan's own findings are the monitor's flags, raised as the spans land. Findings from
    // TraceRoot's detectors are polled by a TraceRoot source, which is not built yet.
    findings: async (): Promise<Flag[]> => [],
  };
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** A span as any TraceSource or span feed hands it over, or null when it is not one. */
export function asSpan(value: unknown): SpanRecord | null {
  if (!isObject(value)) return null;
  const { spanId, traceId, kind, name, startedAt, attrs } = value;
  if (typeof spanId !== 'string' || typeof traceId !== 'string' || typeof kind !== 'string' || typeof name !== 'string') return null;
  if (typeof startedAt !== 'number' || !isObject(attrs)) return null;
  return value as unknown as SpanRecord;
}

/** What `TraceSource.getTrace` returned, as a run; null when it is not one. */
export function asRun(value: unknown): Run | null {
  if (!isObject(value) || !isObject(value.summary) || !Array.isArray(value.spans)) return null;
  const spans = value.spans.map(asSpan);
  if (spans.some((s) => s === null)) return null;
  return { summary: value.summary as unknown as TraceSummary, spans: spans as SpanRecord[] };
}

/** One agent's part of a run: its task span and the spans under it, nested agents left out. */
export type AgentRun = {
  task: SpanRecord;
  /** Its tool spans, oldest first. */
  steps: SpanRecord[];
  /** The hostname most of its steps worked on. */
  site: string | null;
  /** The kind of job, from the task span's `job` attribute. */
  job: string;
  tokens: number;
  /** Its run time without the time spent waiting on the person. */
  ms: number;
  failed: SpanRecord[];
};

export const ANY_JOB = 'any';

function mostCommon(values: string[]): string | null {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

export function agentsOf(run: Run): AgentRun[] {
  const byId = new Map(run.spans.map((s) => [s.spanId, s]));
  const owned = new Map<string, SpanRecord[]>();
  for (const span of run.spans) {
    let at: SpanRecord | undefined = span;
    const seen = new Set<string>();
    while (at && at.kind !== 'task' && !seen.has(at.spanId)) {
      seen.add(at.spanId);
      at = at.parentSpanId ? byId.get(at.parentSpanId) : undefined;
    }
    if (at?.kind !== 'task') continue;
    const list = owned.get(at.spanId);
    if (list) list.push(span);
    else owned.set(at.spanId, [span]);
  }
  return [...owned].map(([taskSpanId, spans]) => {
    const task = byId.get(taskSpanId)!;
    const steps = spans.filter((s) => s.kind === 'tool');
    const waited = spans.filter((s) => s.kind === 'wait').reduce((n, s) => n + s.durationMs, 0);
    return {
      task,
      steps,
      site: mostCommon(steps.flatMap((s) => (s.site ? [s.site] : []))) ?? task.site,
      job: typeof task.attrs.job === 'string' && task.attrs.job ? task.attrs.job : ANY_JOB,
      tokens: spans.reduce((n, s) => n + (s.tokens ? s.tokens.input + s.tokens.output + s.tokens.cacheRead + s.tokens.cacheWrite : 0), 0),
      ms: Math.max(0, task.durationMs - waited),
      failed: spans.filter((s) => s.status === 'error' || s.status === 'timeout'),
    };
  });
}
