// What Browsy calls to record CATScan spans. A span is opened around a piece of work and recorded
// when the work settles; its parent, trace and agent come from the async context, so call sites pass
// no ids. Nothing here can throw into the task, and nothing here is read back to make a decision.
// With monitoring off everything gets NOOP_TELEMETRY.
import type { AgentName, SpanKind, SpanPhase, SpanStatus, SpanTokens } from './model.ts';

export type Attrs = Record<string, unknown>;

export interface SpanStart {
  kind: SpanKind;
  name: string;
  attrs?: Attrs;
  /** Who does the work, for this span and everything under it. Default: inherited. */
  agent?: AgentName;
  /** For a task span: the task id. Later work can be put under this agent with underAgent(). */
  taskId?: string;
  /** Calls after the answer went out are costed apart. Default: inherited. */
  phase?: SpanPhase;
  site?: string | null;
  model?: string | null;
  /** Opens the span at the root of this trace, whatever runs around it. */
  traceId?: string;
  /** Shorter spans are counted, not stored. */
  minMs?: number;
  /** Outside any trace the span is counted, not stored. */
  inTraceOnly?: boolean;
}

/** Columns a span can fill in once the work has told it (the model that answered, its tokens). */
export interface SpanFields {
  name?: string;
  model?: string | null;
  providerId?: string | null;
  tokens?: SpanTokens | null;
  site?: string | null;
}

/** The large part of a span. `shared` parts (a system prompt, a tool list) are stored once by hash. */
export interface SpanPayloadInput {
  input?: unknown;
  output?: unknown;
  shared?: Record<string, unknown>;
}

export interface ActiveSpan {
  readonly spanId: string;
  /** Merged into the span's attrs. */
  set(attrs: Attrs): void;
  update(fields: SpanFields): void;
  /** Default "ok"; a throwing fn makes it "error". */
  status(status: SpanStatus, error?: string | null): void;
  /** Scrubbed (images to sizes, keys and tokens removed) and capped before it is stored. */
  payload(payload: SpanPayloadInput): void;
}

export interface TraceStart {
  traceId: string;
  /** The request's goal or the run's name. */
  name: string;
  /** The root agent. Default "orchestrator". */
  agent?: AgentName;
  attrs?: Attrs;
}

/** A span whose work is already over, recorded with its own times. */
export interface CompletedSpan extends Omit<SpanStart, 'minMs' | 'inTraceOnly' | 'taskId'> {
  startedAt: number;
  endedAt: number;
  status?: SpanStatus;
  error?: string | null;
}

export interface Telemetry {
  /** Runs `fn` as a new trace whose root is an agent's task span, whatever context was around it. */
  trace<T>(start: TraceStart, fn: () => Promise<T>): Promise<T>;
  /** Runs `fn` inside a new span; `fn` is called at once (before this returns). Errors pass through. */
  span<T>(start: SpanStart, fn: (span: ActiveSpan) => Promise<T>): Promise<T>;
  record(span: CompletedSpan): void;
  /** The current trace is this task's (routing has just named it): its spans are recorded there. */
  joinTrace(traceId: string): void;
  /** Runs `fn` with spans tagged with this phase. */
  phase<T>(phase: SpanPhase, fn: () => Promise<T>): Promise<T>;
  /** Runs `fn` at the root of this trace (work started before or beside the trace's own run). */
  inTrace<T>(traceId: string, fn: () => Promise<T>): Promise<T>;
  /**
   * Runs `fn` as work under the agent of task `taskId` in the current trace, even after that agent
   * ended: a worker that a subordinate's findings started. Unknown task: `fn` runs where it is.
   */
  underAgent<T>(taskId: string, fn: () => Promise<T>): Promise<T>;
  /** Merged into the attrs of the span running now (a provider telling its session id). */
  annotate(attrs: Attrs): void;
  /** A marker on the current span. */
  event(name: string, attrs?: Attrs): void;
  /** Adds to a per-minute counter. */
  count(key: string, by?: number): void;
}

const NOOP_SPAN: ActiveSpan = {
  spanId: '',
  set: () => undefined,
  update: () => undefined,
  status: () => undefined,
  payload: () => undefined,
};

export const NOOP_TELEMETRY: Telemetry = {
  trace: (_start, fn) => fn(),
  span: (_start, fn) => fn(NOOP_SPAN),
  record: () => undefined,
  joinTrace: () => undefined,
  phase: (_phase, fn) => fn(),
  inTrace: (_traceId, fn) => fn(),
  underAgent: (_taskId, fn) => fn(),
  annotate: () => undefined,
  event: () => undefined,
  count: () => undefined,
};
