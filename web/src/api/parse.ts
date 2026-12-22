/**
 * The client boundary: JSON from /monitor/api is checked here against the server's own types, once,
 * and the screens trust it after. A field the server adds or renames fails this file's typecheck
 * (every parser lists every key), and an answer in another shape fails here with the path that was
 * wrong, not later as "undefined" somewhere in a screen.
 */
import { ALL_LAYERS, ROLE_ORDER, SPAN_KIND_NAMES, SPAN_PHASES, SPAN_STATUSES } from "../lib/domain.ts";
import type {
  AgentRole,
  Latency,
  LayerTimes,
  OverviewResponse,
  SpanDetailResponse,
  SpanPayload,
  SpanRecord,
  SpanTokens,
  TraceDetailResponse,
  TraceSummary,
  TracesResponse,
} from "./types.ts";

/** Reads a value at a path ("spans[3].kind") or throws saying what was there instead. */
type Parser<T> = (value: unknown, at: string) => T;

function fail(at: string, wanted: string, value: unknown): never {
  const got = value === null ? "null" : Array.isArray(value) ? "a list" : typeof value === "object" ? "an object" : JSON.stringify(value) ?? "nothing";
  throw new Error(`The monitoring API answered in a shape these screens do not know: ${at} should be ${wanted}, and is ${got}. Rebuild web/ on the service's code version.`);
}

/** A count an older service does not send: zero. */
const noneIfMissing: Parser<number> = (v, at) => (v === undefined ? 0 : number(v, at));
const text: Parser<string> = (v, at) => (typeof v === "string" ? v : fail(at, "text", v));
const number: Parser<number> = (v, at) => (typeof v === "number" && Number.isFinite(v) ? v : fail(at, "a number", v));
const flag: Parser<boolean> = (v, at) => (typeof v === "boolean" ? v : fail(at, "true or false", v));
const anything: Parser<unknown> = (v) => v;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const record: Parser<Record<string, unknown>> = (v, at) => (isRecord(v) ? v : fail(at, "an object", v));

function orNull<T>(parser: Parser<T>): Parser<T | null> {
  return (v, at) => (v === null ? null : parser(v, at));
}

function optional<T>(parser: Parser<T>): Parser<T | undefined> {
  return (v, at) => (v === undefined ? undefined : parser(v, at));
}

function list<T>(parser: Parser<T>): Parser<T[]> {
  return (v, at) => (Array.isArray(v) ? v.map((item, i) => parser(item, `${at}[${i}]`)) : fail(at, "a list", v));
}

function oneOf<T extends string>(allowed: readonly T[]): Parser<T> {
  return (v, at) => (typeof v === "string" && (allowed as readonly string[]).includes(v) ? (v as T) : fail(at, `one of ${allowed.join(", ")}`, v));
}

/** An object with exactly the keys of T that the screens read: one parser per key, none left out. */
function shape<T>(fields: { [K in keyof T]-?: Parser<T[K]> }): Parser<T> {
  return (v, at) => {
    const from = record(v, at);
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(fields) as Array<keyof T & string>) out[key] = fields[key](from[key], `${at}.${key}`);
    return out as T;
  };
}

const tokens = shape<SpanTokens>({ input: number, output: number, cacheRead: number, cacheWrite: number });

const layerTimes = shape<LayerTimes>({ channel: number, ai: number, tools: number, store: number, owner: number, runner: number });

const latency = shape<Latency>({ count: number, p50: number, p95: number, max: number });

const span = shape<SpanRecord>({
  spanId: text,
  traceId: text,
  parentSpanId: orNull(text),
  kind: oneOf(SPAN_KIND_NAMES),
  layer: oneOf(ALL_LAYERS),
  name: text,
  agent: text,
  phase: oneOf(SPAN_PHASES),
  status: oneOf(SPAN_STATUSES),
  error: orNull(text),
  startedAt: number,
  durationMs: number,
  selfMs: number,
  model: orNull(text),
  providerId: orNull(text),
  tokens: orNull(tokens),
  costUsd: orNull(number),
  site: orNull(text),
  attrs: record,
  hasPayload: flag,
});

const summary = shape<TraceSummary>({
  traceId: text,
  taskId: orNull(text),
  channel: orNull(text),
  goal: text,
  status: text,
  startedAt: number,
  endedAt: orNull(number),
  wallMs: number,
  workMs: number,
  queueMs: number,
  firstUpdateMs: orNull(number),
  answerMs: orNull(number),
  ownerWaitMs: number,
  layerMs: layerTimes,
  llmCalls: number,
  toolCalls: number,
  toolErrors: number,
  tokens,
  costUsd: number,
  afterAnswerCostUsd: number,
  unpricedCalls: noneIfMissing,
  turns: number,
  agents: number,
  scripts: number,
  anomalies: number,
  waits: number,
  codeVersion: text,
  settingsHash: text,
  settings: record,
});

const payload = shape<SpanPayload>({ spanId: text, traceId: text, input: anything, output: anything, inputBytes: number, outputBytes: number });

const traces = shape<TracesResponse>({
  items: list(summary),
  nextCursor: orNull(text),
  groups: optional(list(shape<NonNullable<TracesResponse["groups"]>[number]>({ key: text, requests: number, answer: latency, costPerRequest: number, doneRate: number }))),
});

const LINK_WHATS = ["asked for", "result read by", "saved page read by", "answer to", "answer sent", "request"] as const;
const link = shape<TraceDetailResponse["links"][number]>({ from: text, to: text, what: oneOf(LINK_WHATS) });
/** An older service sends no links: none, rather than a broken screen. */
const links: Parser<TraceDetailResponse["links"]> = (v, at) => (v === undefined ? [] : list(link)(v, at));
const traceDetail = shape<TraceDetailResponse>({ summary, spans: list(span), live: flag, links });

const spanDetail = shape<SpanDetailResponse>({ span, payload: orNull(payload) });

/** GET /monitor/api/traces */
export const parseTraces = (json: unknown): TracesResponse => traces(json, "traces");
/** GET /monitor/api/traces/:id */
export const parseTraceDetail = (json: unknown): TraceDetailResponse => traceDetail(json, "trace");
/** GET /monitor/api/spans/:id */
export const parseSpanDetail = (json: unknown): SpanDetailResponse => spanDetail(json, "span");

const live = shape<OverviewResponse["live"]>({ activeTraceId: orNull(text) });

/** GET /monitor/api/overview, of which the shell reads one field: the trace running now. */
export const parseRunning = (json: unknown): string | null => live(record(json, "overview").live, "overview.live").activeTraceId;

// ---------- the open parts: attrs and payloads, read by the keys Browsy's taps write ----------

/** The role a task span was given (attrs.role); null on any other span. */
export function agentRoleOf(s: SpanRecord): AgentRole | null {
  const role = s.attrs.role;
  return s.kind === "task" && typeof role === "string" && (ROLE_ORDER as string[]).includes(role) ? (role as AgentRole) : null;
}

/** A supervisor warning, as the anomaly span carries it. */
export interface Anomaly {
  type: string;
  severity: string | null;
  remedy: string | null;
  /** The agent's step the warning came at. */
  step: number | null;
  site: string | null;
  evidence: Record<string, unknown>;
}

export function anomalyOf(s: SpanRecord): Anomaly | null {
  if (s.kind !== "anomaly") return null;
  const { severity, remedy, step, evidence } = s.attrs;
  return {
    type: s.name,
    severity: typeof severity === "string" ? severity : null,
    remedy: typeof remedy === "string" ? remedy : null,
    step: typeof step === "number" ? step : null,
    site: s.site,
    evidence: isRecord(evidence) ? evidence : {},
  };
}

/** One message of a captured model call: Browsy's own message shape, whatever the provider. */
export interface PromptMessage {
  role: string;
  text: string;
  /** Tool calls the assistant made in this message. */
  calls: unknown[];
}

/** A model call's input as the llm tap stores it: `{ messages, system, tools }`. */
export interface CapturedPrompt {
  system: string;
  tools: string[];
  messages: PromptMessage[];
}

/** The prompt of an llm span's payload; null when the input is not a conversation (shown as JSON then). */
export function promptOf(input: unknown): CapturedPrompt | null {
  if (!isRecord(input) || !Array.isArray(input.messages)) return null;
  const messages = input.messages.filter(isRecord).map((m) => ({
    role: typeof m.role === "string" ? m.role : "?",
    text: typeof m.text === "string" ? m.text : "",
    calls: Array.isArray(m.calls) ? m.calls : [],
  }));
  const tools = Array.isArray(input.tools) ? input.tools.flatMap((t) => (isRecord(t) && typeof t.name === "string" ? [t.name] : [])) : [];
  return { system: typeof input.system === "string" ? input.system : "", tools, messages };
}
