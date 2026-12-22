// The Telemetry everything gets when monitoring is on. A span is one object built when the work
// starts and handed to the sink (recorder and live hub) when it settles; no store call is awaited on
// the task's path. Node's AsyncLocalStorage carries the current trace, span, agent and phase through
// awaits. Ported from CATScan's tracer; what differs for Browsy is marked "Browsy:".
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { MetricBuffer } from './metrics.ts';
import { roleAt, SPAN_KINDS, type AgentName, type SpanPhase, type SpanRecord, type SpanTokens } from './model.ts';
import { scrub } from './scrub.ts';
import type { ActiveSpan, Attrs, CompletedSpan, SpanPayloadInput, SpanStart, Telemetry, TraceStart } from './Telemetry.ts';

/** A payload ready for the recorder: scrubbed, not yet serialized or capped. */
export interface PendingPayload {
  input: unknown;
  output: unknown;
  approxBytes: number;
  shared?: Record<string, unknown>;
}

/** A trace id shared by the spans of one context. Provisional until routing names the task. */
interface TraceRef {
  id: string;
  provisional: boolean;
  /** Spans of this trace still open. */
  open: number;
  /** Browsy: finished spans of a provisional trace wait here, so a join moves them all, not only the open ones. */
  held: Array<{ rec: SpanRecord; payload: PendingPayload | null }>;
  /** Browsy: each agent's task span by task id, so later work can be put under it. */
  agents: Map<string, OpenSpan>;
}

interface OpenSpan {
  rec: SpanRecord;
  trace: TraceRef;
  parent: OpenSpan | null;
  /** Browsy: depth of the agent this span's work belongs to: 1 orchestrator, 2 subordinate, 3 worker. */
  level: number;
  minMs: number;
  /** Intervals of recorded children, for self time. */
  children: Array<[number, number]>;
  storeMs: number;
  storeCalls: number;
  payload: SpanPayloadInput | null;
  events: Attrs[];
  ended: boolean;
}

interface Ctx {
  trace: TraceRef;
  span: OpenSpan | null;
  agent: AgentName;
  level: number;
  phase: SpanPhase;
}

export type PayloadMode = 'full' | 'summary' | 'off';

export interface TracerOptions {
  sink(span: SpanRecord, payload: PendingPayload | null): void;
  metrics: MetricBuffer;
  /** USD for a model call, or null when the model has no price. */
  price?(model: string, tokens: SpanTokens, providerId: string | null): number | null;
  /** Attrs every trace root carries: code version and model settings, for before/after comparison. */
  stamp?(): Attrs;
  /** A span has started (the live feed shows what runs now). */
  onStart?(span: SpanRecord): void;
  /** A trace's root agent has ended: its totals can be written. */
  onRootEnd?(traceId: string): void;
  /** full: prompt and reply; summary: the reply or result only; off: none. */
  payloads?: PayloadMode;
  now?(): number;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Length of the union of intervals, clipped to [lo, hi]. */
function unionLength(intervals: Array<[number, number]>, lo: number, hi: number): number {
  const clipped = intervals
    .map(([a, b]): [number, number] => [Math.max(a, lo), Math.min(b, hi)])
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0]);
  let total = 0;
  let curStart = -Infinity;
  let curEnd = -Infinity;
  for (const [a, b] of clipped) {
    if (a > curEnd) {
      if (curEnd > curStart) total += curEnd - curStart;
      curStart = a;
      curEnd = b;
    } else {
      curEnd = Math.max(curEnd, b);
    }
  }
  if (curEnd > curStart) total += curEnd - curStart;
  return total;
}

function newTrace(id: string, provisional: boolean): TraceRef {
  return { id, provisional, open: 0, held: [], agents: new Map() };
}

export class Tracer implements Telemetry {
  private readonly opts: TracerOptions;
  private readonly als = new AsyncLocalStorage<Ctx>();
  private readonly now: () => number;
  private readonly payloadMode: PayloadMode;

  constructor(opts: TracerOptions) {
    this.opts = opts;
    this.now = opts.now ?? Date.now;
    this.payloadMode = opts.payloads ?? 'full';
  }

  trace<T>(start: TraceStart, fn: () => Promise<T>): Promise<T> {
    return this.span({ kind: 'task', name: start.name, traceId: start.traceId, agent: start.agent ?? 'orchestrator', phase: 'answer', attrs: start.attrs }, () => fn());
  }

  span<T>(start: SpanStart, fn: (span: ActiveSpan) => Promise<T>): Promise<T> {
    let open: OpenSpan | null = null;
    try {
      open = this.open(start);
    } catch {
      open = null;
    }
    if (!open) return fn(this.handle(null));
    const span = open;
    const ctx: Ctx = { trace: span.trace, span, agent: span.rec.agent, level: span.level, phase: span.rec.phase };
    let result: Promise<T>;
    try {
      result = Promise.resolve(this.als.run(ctx, () => fn(this.handle(span))));
    } catch (err) {
      this.end(span, err, true);
      throw err;
    }
    return result.then(
      (value) => {
        this.end(span, undefined, false);
        return value;
      },
      (err: unknown) => {
        this.end(span, err, true);
        throw err;
      },
    );
  }

  record(done: CompletedSpan): void {
    try {
      const ctx = this.als.getStore();
      const trace = done.traceId ? newTrace(done.traceId, false) : (ctx?.trace ?? newTrace(randomUUID(), true));
      const parent = done.traceId ? null : (ctx?.span ?? null);
      const durationMs = Math.max(0, done.endedAt - done.startedAt);
      const rec = this.newRecord(done, trace, parent, done.agent ?? ctx?.agent ?? 'system', done.phase ?? ctx?.phase ?? 'answer', done.startedAt);
      rec.status = done.status ?? 'ok';
      rec.error = done.error ?? null;
      rec.durationMs = durationMs;
      rec.selfMs = durationMs;
      if (parent && !parent.ended) parent.children.push([done.startedAt, done.endedAt]);
      this.deliver(trace, rec, null);
    } catch {
      // Monitoring never fails the task.
    }
  }

  joinTrace(traceId: string): void {
    try {
      const trace = this.als.getStore()?.trace;
      if (!trace?.provisional) return;
      trace.id = traceId;
      trace.provisional = false;
      this.release(trace);
    } catch {
      // Monitoring never fails the task.
    }
  }

  phase<T>(phase: SpanPhase, fn: () => Promise<T>): Promise<T> {
    const ctx = this.als.getStore();
    const next: Ctx = ctx ? { ...ctx, phase } : { trace: newTrace(randomUUID(), true), span: null, agent: 'system', level: 0, phase };
    return this.als.run(next, fn);
  }

  inTrace<T>(traceId: string, fn: () => Promise<T>): Promise<T> {
    const ctx = this.als.getStore();
    return this.als.run({ trace: newTrace(traceId, false), span: null, agent: 'system', level: 0, phase: ctx?.phase ?? 'answer' }, fn);
  }

  underAgent<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
    const ctx = this.als.getStore();
    const agent = ctx?.trace.agents.get(taskId);
    if (!ctx || !agent) return fn();
    return this.als.run({ trace: agent.trace, span: agent, agent: agent.rec.agent, level: agent.level, phase: ctx.phase }, fn);
  }

  annotate(attrs: Attrs): void {
    try {
      const span = this.als.getStore()?.span;
      if (span && !span.ended) Object.assign(span.rec.attrs, attrs);
    } catch {
      // Monitoring never fails the task.
    }
  }

  event(name: string, attrs?: Attrs): void {
    try {
      this.als.getStore()?.span?.events.push({ name, at: this.now(), ...attrs });
    } catch {
      // Monitoring never fails the task.
    }
  }

  count(key: string, by = 1): void {
    try {
      this.opts.metrics.add(key, by, 1);
    } catch {
      // Monitoring never fails the task.
    }
  }

  /** Time of one store call, counted for its method; an outermost call is also charged to the span it ran in. */
  storeCall(method: string, ms: number, outermost: boolean): void {
    try {
      const span = this.als.getStore()?.span;
      if (outermost && span && !span.ended) {
        span.storeMs += ms;
        span.storeCalls += 1;
      }
      this.opts.metrics.add(`store.${method}`, ms, 1);
    } catch {
      // Monitoring never fails the task.
    }
  }

  private open(start: SpanStart): OpenSpan | null {
    const ctx = this.als.getStore();
    if (start.inTraceOnly && !ctx && !start.traceId) {
      this.opts.metrics.add(`${start.kind}.untraced.${start.name}`, 0, 1);
      return null;
    }
    // Browsy: an agent started outside any trace (a test, a script) is its own trace, named by its task.
    const ownId = start.traceId ?? (!ctx && start.kind === 'task' ? start.taskId : undefined);
    const trace = ownId ? newTrace(ownId, false) : (ctx?.trace ?? newTrace(randomUUID(), true));
    const parent = ownId ? null : (ctx?.span ?? null);
    const level = start.kind === 'task' ? (parent ? (ctx?.level ?? 0) : 0) + 1 : (ctx?.level ?? 0);
    const rec = this.newRecord(start, trace, parent, start.agent ?? ctx?.agent ?? 'system', start.phase ?? ctx?.phase ?? 'answer', this.now());
    if (start.kind === 'task') {
      // The role an agent gives itself (a worker two levels down) wins over the one its depth suggests.
      Object.assign(rec.attrs, { role: typeof rec.attrs.role === 'string' ? rec.attrs.role : roleAt(level), level }, start.taskId ? { taskId: start.taskId } : {});
      if (!parent) Object.assign(rec.attrs, this.stamp());
    }
    const span: OpenSpan = { rec, trace, parent, level, minMs: start.minMs ?? 0, children: [], storeMs: 0, storeCalls: 0, payload: null, events: [], ended: false };
    trace.open += 1;
    if (start.kind === 'task' && start.taskId) trace.agents.set(start.taskId, span);
    if (span.minMs === 0) this.opts.onStart?.(rec);
    return span;
  }

  private stamp(): Attrs {
    try {
      return this.opts.stamp?.() ?? {};
    } catch {
      return {};
    }
  }

  private newRecord(
    start: Omit<SpanStart, 'minMs' | 'inTraceOnly' | 'taskId'>,
    trace: TraceRef,
    parent: OpenSpan | null,
    agent: AgentName,
    phase: SpanPhase,
    startedAt: number,
  ): SpanRecord {
    return {
      spanId: randomUUID(),
      traceId: trace.id,
      parentSpanId: parent?.rec.spanId ?? null,
      kind: start.kind,
      layer: SPAN_KINDS[start.kind],
      name: start.name,
      agent,
      phase,
      status: 'ok',
      error: null,
      startedAt,
      durationMs: 0,
      selfMs: 0,
      model: start.model ?? null,
      providerId: null,
      tokens: null,
      costUsd: null,
      site: start.site ?? null,
      attrs: { ...start.attrs },
      hasPayload: false,
    };
  }

  private handle(span: OpenSpan | null): ActiveSpan {
    const rec = span?.rec;
    return {
      spanId: rec?.spanId ?? '',
      set: (attrs) => {
        if (rec) Object.assign(rec.attrs, attrs);
      },
      update: (fields) => {
        if (rec) Object.assign(rec, fields);
      },
      status: (status, error) => {
        if (!rec) return;
        rec.status = status;
        rec.error = error ?? null;
      },
      payload: (payload) => {
        if (span) span.payload = payload;
      },
    };
  }

  private end(span: OpenSpan, err: unknown, threw: boolean): void {
    try {
      span.ended = true;
      span.trace.open -= 1;
      const rec = span.rec;
      const endedAt = this.now();
      rec.durationMs = Math.max(0, endedAt - rec.startedAt);
      if (threw) {
        rec.status = 'error';
        rec.error = errorText(err);
      }
      if (rec.durationMs < span.minMs) {
        this.opts.metrics.add(`${rec.kind}.short.${rec.name}`, rec.durationMs, 1);
        if (span.trace.provisional && span.trace.open === 0) this.release(span.trace);
        return;
      }
      rec.selfMs = rec.durationMs - unionLength(span.children, rec.startedAt, endedAt);
      if (span.storeCalls > 0) Object.assign(rec.attrs, { storeMs: Math.round(span.storeMs * 10) / 10, storeCalls: span.storeCalls });
      if (span.events.length > 0) rec.attrs.events = span.events;
      if (rec.kind === 'llm' && rec.model && rec.tokens && rec.costUsd === null) {
        rec.costUsd = this.opts.price?.(rec.model, rec.tokens, rec.providerId) ?? null;
      }
      const parent = span.parent;
      if (parent && !parent.ended && parent.trace === span.trace) parent.children.push([rec.startedAt, endedAt]);
      const payload = this.pendingPayload(span.payload);
      rec.hasPayload = payload !== null;
      this.deliver(span.trace, rec, payload);
    } catch {
      // Monitoring never fails the task.
    }
  }

  /** To the sink, or held while the trace is provisional (until it is named, or nothing in it is open). */
  private deliver(trace: TraceRef, rec: SpanRecord, payload: PendingPayload | null): void {
    trace.held.push({ rec, payload });
    if (!trace.provisional || trace.open === 0) this.release(trace);
  }

  private release(trace: TraceRef): void {
    const held = trace.held;
    trace.held = [];
    for (const { rec, payload } of held) {
      rec.traceId = trace.id;
      this.opts.sink(rec, payload);
      if (rec.kind === 'task' && rec.parentSpanId === null) this.opts.onRootEnd?.(rec.traceId);
    }
  }

  private pendingPayload(p: SpanPayloadInput | null): PendingPayload | null {
    if (!p || this.payloadMode === 'off') return null;
    const input = this.payloadMode === 'full' ? scrub(p.input) : { value: undefined, approxBytes: 0 };
    const output = scrub(p.output);
    return {
      input: input.value,
      output: output.value,
      approxBytes: input.approxBytes + output.approxBytes,
      ...(p.shared && this.payloadMode === 'full' ? { shared: p.shared } : {}),
    };
  }
}
