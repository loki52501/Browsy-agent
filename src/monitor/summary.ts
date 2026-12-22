// Per-trace totals, written when a trace's root agent ends and rewritten when a late delivery (the
// answer going out) adds to the trace. Built from the stored spans plus the task as the event log
// knows it. Ported from CATScan; Browsy has no outbox, approvals or hand-offs, so first update,
// answer and owner-wait times come from the channel.out and wait spans themselves.
import { SPAN_KINDS, type LayerTimes, type SpanRecord, type SpanTokens, type TraceSummary } from './model.ts';
import type { TelemetryStore } from './store/TelemetryStore.ts';

/** What the summary needs of the task behind a trace, when there is one. */
export interface TaskInfo {
  id: string;
  request: string;
  channel: string;
  status: string;
  createdAt: number;
}

export interface SummaryInput {
  traceId: string;
  spans: SpanRecord[];
  task: TaskInfo | null;
  now: number;
}

const end = (s: SpanRecord): number => s.startedAt + s.durationMs;
const minOf = (xs: Array<number | null>): number | null => {
  const ok = xs.filter((x): x is number => x !== null);
  return ok.length ? Math.min(...ok) : null;
};
const maxOf = (xs: Array<number | null>): number | null => {
  const ok = xs.filter((x): x is number => x !== null);
  return ok.length ? Math.max(...ok) : null;
};

function emptyLayers(): LayerTimes {
  return { channel: 0, ai: 0, tools: 0, store: 0, owner: 0, runner: 0 };
}

/** Spans that are, or sit under, an inbound message: what was sent there is the routing reply, not an update. */
function underInbound(spans: SpanRecord[]): Set<string> {
  const byId = new Map(spans.map((s) => [s.spanId, s]));
  const out = new Set<string>();
  for (const s of spans) {
    for (let at: SpanRecord | undefined = s; at; at = at.parentSpanId ? byId.get(at.parentSpanId) : undefined) {
      if (at.kind === 'channel.in') {
        out.add(s.spanId);
        break;
      }
    }
  }
  return out;
}

/** The totals of one trace. Pure: the same input always gives the same summary. */
export function summarize(input: SummaryInput): TraceSummary {
  const { spans, task } = input;
  const roots = spans.filter((s) => s.kind === 'task' && s.parentSpanId === null).sort((a, b) => a.startedAt - b.startedAt);
  const root = roots[0];
  const llm = spans.filter((s) => s.kind === 'llm');
  const tools = spans.filter((s) => s.kind === 'tool');

  const layerMs = emptyLayers();
  for (const s of spans) {
    // Whole milliseconds, so the layers add up to the work time exactly.
    const storeMs = Math.round(Math.min(s.selfMs, Math.max(0, Number(s.attrs.storeMs ?? 0))));
    layerMs[SPAN_KINDS[s.kind]] += s.selfMs - storeMs;
    layerMs.store += storeMs;
  }
  const workMs = Object.values(layerMs).reduce((a, b) => a + b, 0);

  const tokens: SpanTokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let costUsd = 0;
  let afterAnswerCostUsd = 0;
  for (const s of llm) {
    if (s.tokens) {
      tokens.input += s.tokens.input;
      tokens.output += s.tokens.output;
      tokens.cacheRead += s.tokens.cacheRead;
      tokens.cacheWrite += s.tokens.cacheWrite;
    }
    if (s.phase === 'after_answer') afterAnswerCostUsd += s.costUsd ?? 0;
    else costUsd += s.costUsd ?? 0;
  }

  // The first inbound message: the channel.in that created the task starts a little before the task does.
  const channelIns = spans.filter((s) => s.kind === 'channel.in');
  const startedAt = minOf([task?.createdAt ?? null, ...channelIns.map((s) => s.startedAt)]) ?? minOf(spans.map((s) => s.startedAt)) ?? input.now;
  const runStart = root?.startedAt ?? startedAt;
  const rootEnd = roots.length > 0 ? maxOf(roots.map(end)) : null;

  // Messages to the person, not counting the routing reply to the message that started the trace.
  const inbound = underInbound(spans);
  const sent = spans.filter((s) => s.kind === 'channel.out' && s.name === 'send' && s.status === 'ok');
  const updates = sent.filter((s) => !inbound.has(s.spanId));
  // The answer is the first message sent once the root agent has ended; without one, the end itself.
  const answerAt = minOf(updates.filter((s) => rootEnd !== null && s.startedAt >= rootEnd).map(end)) ?? rootEnd;
  const firstUpdateAt = minOf([...updates.filter((s) => s.startedAt >= runStart).map(end), answerAt]);
  const lastDelivery = maxOf(sent.map(end));
  const endedAt = rootEnd === null ? null : maxOf([rootEnd, lastDelivery]);

  const waits = spans.filter((s) => s.kind === 'wait');
  const stamp = root?.attrs ?? {};
  const rootOutcome = root ? String(root.attrs.outcome ?? (root.status === 'ok' ? 'done' : root.status)) : 'unknown';
  return {
    traceId: input.traceId,
    taskId: task?.id ?? (typeof stamp.taskId === 'string' ? stamp.taskId : null),
    channel: task?.channel ?? (typeof channelIns[0]?.attrs.channel === 'string' ? channelIns[0].attrs.channel : null),
    goal: task?.request ?? root?.name ?? '',
    status: task?.status ?? rootOutcome,
    startedAt,
    endedAt,
    wallMs: Math.max(0, (endedAt ?? input.now) - startedAt),
    workMs,
    queueMs: Math.max(0, runStart - startedAt),
    firstUpdateMs: firstUpdateAt === null ? null : Math.max(0, firstUpdateAt - startedAt),
    answerMs: answerAt === null ? null : Math.max(0, answerAt - startedAt),
    ownerWaitMs: Math.round(waits.reduce((n, s) => n + s.durationMs, 0)),
    layerMs,
    llmCalls: llm.length,
    toolCalls: tools.length,
    toolErrors: tools.filter((s) => s.status === 'error').length,
    tokens,
    costUsd,
    afterAnswerCostUsd,
    unpricedCalls: llm.filter((s) => s.costUsd === null).length,
    turns: spans.filter((s) => s.kind === 'turn').length,
    agents: spans.filter((s) => s.kind === 'task').length,
    scripts: tools.filter((s) => s.name === 'run_js').length,
    anomalies: spans.filter((s) => s.kind === 'anomaly').length,
    waits: waits.length,
    codeVersion: typeof stamp.codeVersion === 'string' ? stamp.codeVersion : '',
    settingsHash: typeof stamp.settingsHash === 'string' ? stamp.settingsHash : '',
    settings: (stamp.settings as Record<string, unknown> | undefined) ?? {},
  };
}

/**
 * Spans whose parent was lost in a restart (it was open when the process stopped) hang under the
 * root of the trace, marked `reattached`. Read-time only: rows are not changed.
 */
export function reattachOrphans(spans: SpanRecord[]): SpanRecord[] {
  const ids = new Set(spans.map((s) => s.spanId));
  const roots = spans.filter((s) => s.kind === 'task' && s.parentSpanId === null).sort((a, b) => a.startedAt - b.startedAt);
  const fallback = roots.at(-1);
  if (!fallback) return spans;
  return spans.map((s) => {
    if (s.parentSpanId === null || ids.has(s.parentSpanId)) return s;
    const root = roots.find((r) => r.startedAt >= s.startedAt) ?? fallback;
    return { ...s, parentSpanId: root.spanId, attrs: { ...s.attrs, reattached: true } };
  });
}

/** How long after a summary a late delivery still rewrites it. */
const LATE_WINDOW_MS = 15 * 60_000;
const LATE_DEBOUNCE_MS = 2_000;

export interface SummarizerDeps {
  store: TelemetryStore;
  /** Writes the recorder's queue, so the trace's newest spans are stored first. */
  flush: () => Promise<void>;
  /** The task behind a trace id, if the event log has one. */
  taskOf?: (traceId: string) => TaskInfo | null;
  onSummary?: (summary: TraceSummary) => void;
  onError?: () => void;
  now?: () => number;
}

/** Writes a trace's summary when its root agent ends, and again after a late delivery. */
export class Summarizer {
  private readonly pending = new Map<string, ReturnType<typeof setTimeout> | null>();
  private readonly summarizedAt = new Map<string, number>();
  private running: Promise<void> = Promise.resolve();
  private readonly deps: SummarizerDeps;

  constructor(deps: SummarizerDeps) {
    this.deps = deps;
  }

  rootEnded(traceId: string): void {
    this.summarizedAt.set(traceId, this.now());
    this.schedule(traceId, 0);
  }

  /** A span that lands after its trace's root ended (the answer's delivery, most often) rewrites the summary. */
  spanRecorded(span: SpanRecord): void {
    if (span.kind === 'task' && span.parentSpanId === null) return;
    const at = this.summarizedAt.get(span.traceId);
    if (at !== undefined && this.now() - at < LATE_WINDOW_MS) this.schedule(span.traceId, LATE_DEBOUNCE_MS);
  }

  /** Writes every summary still waiting (tests, shutdown, the report script). */
  async flush(): Promise<void> {
    const waiting = [...this.pending.entries()];
    for (const [traceId, timer] of waiting) {
      if (timer) clearTimeout(timer);
      this.pending.delete(traceId);
      this.enqueue(traceId);
    }
    await this.running;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private schedule(traceId: string, delayMs: number): void {
    const existing = this.pending.get(traceId);
    if (existing) clearTimeout(existing);
    if (delayMs === 0) {
      this.pending.delete(traceId);
      this.enqueue(traceId);
      return;
    }
    const timer = setTimeout(() => {
      this.pending.delete(traceId);
      this.enqueue(traceId);
    }, delayMs);
    timer.unref?.();
    this.pending.set(traceId, timer);
  }

  /** One summary at a time, in order. */
  private enqueue(traceId: string): void {
    this.running = this.running.then(() => this.write(traceId));
  }

  private async write(traceId: string): Promise<void> {
    try {
      await this.deps.flush();
      const spans = await this.deps.store.listSpans(traceId);
      if (!spans.some((s) => s.kind === 'task')) return;
      const summary = summarize({ traceId, spans, task: this.deps.taskOf?.(traceId) ?? null, now: this.now() });
      await this.deps.store.upsertSummary(summary);
      this.deps.onSummary?.(summary);
    } catch {
      this.deps.onError?.();
    }
  }
}
