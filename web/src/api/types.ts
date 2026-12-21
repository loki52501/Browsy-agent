/**
 * The screens' view of the server contract. Every response shape comes from Browsy's src/monitor as
 * a type only, so the screens and the read API cannot drift apart; ./parse.ts checks the JSON
 * against these at the boundary.
 */
export type {
  Latency,
  LayerTimes,
  OverviewResponse,
  Page,
  Range,
  SpanDetailResponse,
  SpanPayload,
  SpanRecord,
  SpanTokens,
  TraceDetailResponse,
  TraceQuery,
  TraceSortKey,
  TraceSummary,
  TracesResponse,
} from "../../../src/monitor/api.ts";
export type { AgentRole, SPAN_KINDS, SpanKind, SpanLayer, SpanPhase, SpanStatus } from "../../../src/monitor/model.ts";

import type { SpanDetailResponse, TraceDetailResponse, TraceQuery, TracesResponse } from "../../../src/monitor/api.ts";

/** Everything the screens read: GET /monitor/api/traces, /traces/:id and /spans/:id, and what runs now. */
export interface Api {
  traces(query: TraceQuery): Promise<TracesResponse>;
  trace(id: string): Promise<TraceDetailResponse>;
  span(id: string): Promise<SpanDetailResponse>;
  /** The id of the trace running now, or null. A running trace is not in the list until it ends. */
  running(): Promise<string | null>;
}
