// CATScan telemetry shapes, ported from the CATS app (app/src/model/telemetry.ts) for Browsy.
// CATS = Channel -> AI -> Tools -> Store. One trace per request; a span is one timed piece of work
// with a parent, so a trace is a tree. Field names follow OpenTelemetry where one exists.

/** The CATS layer a span's own time is charged to. `owner` = waiting on the person; `runner` = glue. */
export type SpanLayer = 'channel' | 'ai' | 'tools' | 'store' | 'owner' | 'runner';

/** Every span kind, with the layer its self time counts under. One table, read everywhere. */
export const SPAN_KINDS = {
  'channel.in': 'channel',
  'channel.out': 'channel',
  /** One agent's whole run: the request's orchestrator, a subordinate under it, or a worker under that. */
  task: 'runner',
  turn: 'runner',
  llm: 'ai',
  /** One browser action of an agent: act, the look after it, and the step record. */
  tool: 'tools',
  /** The browser session itself: opening it (provider, session id, proxies) and closing it. */
  engine: 'tools',
  /** A warning from the supervisor: loop, stall, error streak, blocked page. */
  anomaly: 'runner',
  wait: 'owner',
} as const satisfies Record<string, SpanLayer>;

export type SpanKind = keyof typeof SPAN_KINDS;

export type SpanStatus = 'ok' | 'error' | 'blocked' | 'timeout' | 'stalled' | 'cancelled' | 'unknown';

/** Who did the work: an agent, named by its task's title, or "system" (channels, glue). */
export type AgentName = string;

/** An agent's place in its request's tree, by depth: at most three levels. */
export const AGENT_ROLES = ['orchestrator', 'subordinate', 'worker'] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];

/** The role of an agent at `level` (1 is the trace's root agent). A level past three is still a worker. */
export const roleAt = (level: number): AgentRole => AGENT_ROLES[Math.min(Math.max(level, 1), AGENT_ROLES.length) - 1] ?? 'worker';

/** The hostname a span worked on, from a page address; null when there is none. */
export function siteOf(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname || null;
  } catch {
    return null;
  }
}

/**
 * Where a span ran, in attrs.where: "service:<host>", "notte:<session id>", "chrome:<host>" (a local
 * browser on the service's machine) or "smol:<machine id>". A model call's place is its provider and model.
 */
export const browserWhere = (provider: string, sessionId?: string): string => (sessionId ? `${provider}:${sessionId}` : `chrome:local`);

/** Calls made after the answer went out are costed apart. */
export type SpanPhase = 'answer' | 'after_answer';

/** Token counts of one model call (OpenTelemetry gen_ai.usage.*). `input` is fresh input, without cache reads. */
export interface SpanTokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** One finished span, as stored. */
export interface SpanRecord {
  spanId: string;
  traceId: string;
  parentSpanId: string | null;
  kind: SpanKind;
  layer: SpanLayer;
  /** Short label: tool name, purpose, channel, command. */
  name: string;
  agent: AgentName;
  phase: SpanPhase;
  status: SpanStatus;
  error: string | null;
  startedAt: number; // epoch ms
  durationMs: number;
  /** Duration minus the union of its children's intervals. Layer totals are sums of this. */
  selfMs: number;
  model: string | null;
  /** The model endpoint that served the call ("anthropic", "openai"). */
  providerId: string | null;
  tokens: SpanTokens | null;
  costUsd: number | null;
  /** Hostname the span worked on. */
  site: string | null;
  /** Everything else, small: routing result, effect, role, severity, counts. */
  attrs: Record<string, unknown>;
  hasPayload: boolean;
}

/** The large part of a span (prompt and reply, an action and its result), scrubbed and capped. */
export interface SpanPayload {
  spanId: string;
  traceId: string;
  input: unknown;
  output: unknown;
  /** Real size before the 256 KB cap, per side. */
  inputBytes: number;
  outputBytes: number;
}

/** Milliseconds per layer. */
export type LayerTimes = Record<SpanLayer, number>;

/** One row per trace, written when its root agent ends (and rewritten when a late delivery lands). */
export interface TraceSummary {
  traceId: string;
  taskId: string | null;
  channel: string | null;
  goal: string;
  status: string;
  startedAt: number;
  endedAt: number | null;
  /** What the person waited, first inbound to last delivery. */
  wallMs: number;
  /** Sum of self time over all spans (larger than wall when agents run side by side). */
  workMs: number;
  queueMs: number;
  firstUpdateMs: number | null;
  answerMs: number | null;
  ownerWaitMs: number;
  layerMs: LayerTimes;
  llmCalls: number;
  toolCalls: number;
  toolErrors: number;
  tokens: SpanTokens;
  costUsd: number;
  afterAnswerCostUsd: number;
  /** Model calls with no price: the costs above leave them out. */
  unpricedCalls: number;
  turns: number;
  /** Agents in the tree, the root included. */
  agents: number;
  /** run_js code actions. */
  scripts: number;
  anomalies: number;
  waits: number;
  codeVersion: string;
  /** Hash of the model settings the trace ran with; `settings` holds them. */
  settingsHash: string;
  settings: Record<string, unknown>;
}

/** Per-minute gauge or counter. */
export interface MetricPoint {
  name: string;
  minute: number; // epoch ms, floored to the minute
  value: number;
  count: number;
}
