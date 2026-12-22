// The CATScan read API under /monitor/api: response shapes only, so a future web screen can import
// them as types and cannot drift from the server. Every list endpoint takes ?from=&to= (epoch ms,
// default the last 24 hours) and pages with ?cursor=&limit=. Ported from CATScan; Browsy-specific
// changes: no scripts, gate, approvals, screenshots or settings endpoints; agents and anomalies instead.
import type { SpanLink } from './links.ts';
import type { AgentRole, LayerTimes, SpanPayload, SpanRecord, SpanTokens, TraceSummary } from './model.ts';

export type { LayerTimes, SpanPayload, SpanRecord, SpanTokens, TraceSummary };

export interface Range {
  from: number;
  to: number;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

/** p50/p95/max in ms, plus a count. */
export interface Latency {
  count: number;
  p50: number;
  p95: number;
  max: number;
}

/** One bucket of a time series. */
export interface Bucket {
  t: number;
  value: number;
}

export interface LayerCard {
  layer: 'channel' | 'ai' | 'tools' | 'store';
  calls: number;
  shareOfTime: number; // 0..1 of work time
  errors: number;
  latency: Latency;
  costUsd: number;
}

/** GET /monitor/api/overview */
export interface OverviewResponse {
  range: Range;
  requests: number;
  doneRate: number; // 0..1
  answer: Latency;
  firstUpdate: Latency;
  costUsd: number;
  costPerRequest: number;
  afterAnswerCostUsd: number;
  cacheHitRate: number; // cache read tokens / all input tokens
  layers: LayerCard[];
  layerMs: LayerTimes;
  ownerWaitMs: number;
  series: {
    answerP50: Bucket[];
    answerP95: Bucket[];
    costByRole: Array<{ role: string; buckets: Bucket[] }>;
    requests: Bucket[];
  };
  slowestTools: Array<{ name: string; p95: number; calls: number }>;
  costliestRoles: Array<{ role: string; costUsd: number; calls: number }>;
  /** Sites where the supervisor saw the agent blocked or stuck. */
  troubleSites: Array<{ site: string; anomalies: number; toolErrors: number }>;
  live: { activeTraceId: string | null };
}

/** The numeric fields of a trace summary the Traces list sorts by. */
export type TraceSortKey = 'startedAt' | 'wallMs' | 'answerMs' | 'costUsd' | 'turns' | 'llmCalls' | 'toolCalls' | 'ownerWaitMs' | 'agents';

/**
 * Query of GET /monitor/api/traces. Each filter narrows the list. A value outside a closed set (role,
 * scripts, errorsIn, sort, order, groupBy) is refused with 400. `nextCursor` follows the sort.
 */
export interface TraceQuery extends Range {
  status?: string;
  channel?: string;
  /** Words in the goal, any case. */
  q?: string;
  codeVersion?: string;
  settingsHash?: string;
  groupBy?: 'codeVersion' | 'settingsHash';
  /** Traces with a tool span of this name. */
  tool?: string;
  /** Traces with a span on this hostname. */
  site?: string;
  /** Traces with a model call on this model id. */
  model?: string;
  /** Traces with a model call for this role (lead or judge). With `model`, the same call has both. */
  role?: string;
  /** Traces with an anomaly of this type (loop, stall, blocked, ...). */
  anomaly?: string;
  /** "with" (scripts > 0) or "without" (scripts = 0) a run_js code action. */
  scripts?: 'with' | 'without';
  /** Traces with a failed span charged to this layer. */
  errorsIn?: string;
  /** Default startedAt, newest first. */
  sort?: TraceSortKey;
  order?: 'asc' | 'desc';
  cursor?: string;
  limit?: number;
}

/** GET /monitor/api/traces, with the TraceQuery above. `groups` when groupBy is set: of every matching trace. */
export type TracesResponse = Page<TraceSummary> & {
  groups?: Array<{ key: string; requests: number; answer: Latency; costPerRequest: number; doneRate: number }>;
};

/** GET /monitor/api/traces/:id */
export type { SpanLink, LinkWhat } from './links.ts';

export interface TraceDetailResponse {
  summary: TraceSummary;
  spans: SpanRecord[]; // sorted by startedAt; tree via parentSpanId
  live: boolean; // still running: more spans arrive on /monitor/api/live
  /** What went where: which span's output came into which (src/monitor/links.ts). */
  links: SpanLink[];
}

/** GET /monitor/api/spans/:id: the span and its payload (prompt and reply, or action and result). */
export interface SpanDetailResponse {
  span: SpanRecord;
  payload: SpanPayload | null;
}

export interface ModelRow {
  role: string;
  providerId: string | null;
  model: string;
  calls: number;
  errors: number;
  tokens: SpanTokens;
  costUsd: number;
  latency: Latency;
  stopReasons: Record<string, number>;
  cacheHitRate: number;
}

/** GET /monitor/api/models */
export interface ModelsResponse {
  rows: ModelRow[];
  /** Input tokens by turn number: does context grow too fast? */
  inputByTurn: Array<{ turn: number; p50: number; p95: number }>;
  largest: SpanRecord[];
  slowest: SpanRecord[];
}

/** GET /monitor/api/tools */
export interface ToolsResponse {
  tools: Array<{ name: string; role: AgentRole; calls: number; errors: number; latency: Latency; shareOfTime: number; effects: Record<string, number> }>;
  anomalies: Array<{ type: string; severity: string; remedy: string; count: number }>;
  agents: { count: number; byRole: Record<string, number>; byOutcome: Record<string, number>; duration: Latency; turns: Latency };
  waits: { count: number; wait: Latency };
  sessions: { count: number; byProvider: Record<string, number>; open: Latency };
  sites: Array<{ site: string; actions: number; act: Latency; errors: number; anomalies: number }>;
}

/** GET /monitor/api/tools/sites */
export type ToolSitesResponse = Pick<ToolsResponse, 'sites'>;
/** GET /monitor/api/agents: agents by role and outcome, and the waits on the person. */
export type AgentsResponse = Pick<ToolsResponse, 'agents' | 'waits' | 'sessions'>;
/** GET /monitor/api/anomalies */
export type AnomaliesResponse = Pick<ToolsResponse, 'anomalies'>;

/** GET /monitor/api/channels */
export interface ChannelsResponse {
  channels: Array<{
    channel: string;
    inbound: number;
    routing: Record<string, number>; // started_task, to_task, stop, asked_which, replied, ...
    queue: Latency;
    firstUpdate: Latency;
    answer: Latency;
    outbound: number;
    failed: number;
    delivery: Latency;
  }>;
  /** in-channel -> routing -> out-channels. */
  paths: Array<{ from: string; routing: string; to: string[]; count: number }>;
}

/** GET /monitor/api/channels/paths */
export type ChannelPathsResponse = Pick<ChannelsResponse, 'paths'>;

/**
 * GET /monitor/api/export?what=traces|spans&format=csv|ndjson: one row per trace summary or span of
 * the range (CSV: nested values as JSON).
 */

/** GET /monitor/api/store */
export interface StoreResponse {
  methods: Array<{ method: string; calls: number; latency: Latency; totalMs: number }>;
  telemetry: { spans: number; payloads: number; summaries: number; bytes: number; oldest: number | null; lastCleanup: number | null };
}

/** GET /monitor/api/system */
export interface SystemResponse {
  codeVersion: string;
  startedAt: number;
  restarts: number;
  models: Record<string, unknown>;
  memory: { freeMb: Bucket[] };
  queues: { telemetry: number };
  droppedSpans: number;
  missingPrices: string[];
  monitor: { mode: 'on' | 'off'; payloads: 'full' | 'summary' | 'off'; payloadDays: number; spanDays: number; store: string };
}

/** GET /monitor/api/live (SSE): one JSON object per `data:` line. */
export type LiveEvent =
  | { type: 'span'; span: SpanRecord }
  | { type: 'span-start'; spanId: string; traceId: string; parentSpanId: string | null; kind: SpanRecord['kind']; name: string; agent: SpanRecord['agent']; startedAt: number }
  | { type: 'trace'; summary: TraceSummary }
  | { type: 'agent'; traceId: string; agent: string; role: string; status: string; step: string | null };

export interface ApiError {
  error: string;
}
