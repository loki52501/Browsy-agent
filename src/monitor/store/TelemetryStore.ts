// Where CATScan keeps spans, payloads, summaries and metric points: the interface CATScan's Store
// had for telemetry (Store["telemetry"]), without the app's other tables. Three stores implement it:
// memory (tests), file (JSONL under the data folder, the default) and Postgres (with DATABASE_URL).
import type { MetricPoint, SpanKind, SpanPayload, SpanRecord, TraceSummary } from '../model.ts';

/** One recorder flush: finished spans, their payloads (and shared prompt blobs), metric points. */
export interface WriteTelemetryInput {
  spans: SpanRecord[];
  /** `createdAt` (epoch ms, default now) starts the payload's retention clock. */
  payloads: Array<SpanPayload & { createdAt?: number }>;
  /** Added to the point of the same name and minute. */
  metrics: MetricPoint[];
  /** Spans that have just started, as start records: listed by openSpans until their finished record comes. */
  opened?: SpanRecord[];
}

/** Trace summaries started in [from, to), newest first, a page at a time. */
export interface SummaryQuery {
  from: number;
  to: number;
  status?: string;
  channel?: string;
  codeVersion?: string;
  settingsHash?: string;
  /** Words in the goal, any case. */
  q?: string;
  limit: number;
  /** The `nextCursor` of the previous page. */
  cursor?: string | null;
}

/** Spans started in [from, to), oldest first, at most `limit`. */
export interface SpanQuery {
  from: number;
  to: number;
  kinds?: SpanKind[];
  limit: number;
}

/** Sizes and counts for the Store and System screens. */
export interface TelemetryStats {
  spans: number;
  payloads: number;
  summaries: number;
  bytes: number;
  oldestSpan: number | null;
}

/** Rows older than these times are deleted; summaries are kept. */
export interface TelemetryCutoffs {
  spans: Date;
  payloads: Date;
  metrics: Date;
}

export interface TelemetryStore {
  /** Idempotent: a span already stored is left as it is; a payload written again is touched (a shared blob stays alive). */
  write(input: WriteTelemetryInput): Promise<void>;
  listSpans(traceId: string): Promise<SpanRecord[]>;
  /** Spans started and not yet ended (of one trace, or all), as their start records. A run is visible while it runs. */
  openSpans(traceId?: string): Promise<SpanRecord[]>;
  querySpans(query: SpanQuery): Promise<SpanRecord[]>;
  stats(): Promise<TelemetryStats>;
  getSpan(spanId: string): Promise<SpanRecord | null>;
  /** A span's payload, or a shared blob by its "sha256:" id. */
  getPayload(id: string): Promise<SpanPayload | null>;
  upsertSummary(summary: TraceSummary): Promise<void>;
  getSummary(traceId: string): Promise<TraceSummary | null>;
  listSummaries(query: SummaryQuery): Promise<{ items: TraceSummary[]; nextCursor: string | null }>;
  /** Metric points with `from <= minute < to`, oldest first. */
  listMetrics(range: { from: number; to: number }): Promise<MetricPoint[]>;
  deleteBefore(cutoffs: TelemetryCutoffs): Promise<{ spans: number; payloads: number; metrics: number }>;
  close(): Promise<void>;
}

/** A page cursor: the start time and trace id of the last row shown (rows sort newest first). */
export function encodeCursor(s: Pick<TraceSummary, 'startedAt' | 'traceId'>): string {
  return `${s.startedAt}~${s.traceId}`;
}

export function decodeCursor(cursor: string | null | undefined): { startedAt: number; traceId: string } | null {
  if (!cursor) return null;
  const i = cursor.indexOf('~');
  const startedAt = Number(cursor.slice(0, i));
  return i > 0 && Number.isFinite(startedAt) ? { startedAt, traceId: cursor.slice(i + 1) } : null;
}

/** `rows` holds up to limit + 1 rows: the extra one says whether there is a next page. */
export function pageOf(rows: TraceSummary[], limit: number): { items: TraceSummary[]; nextCursor: string | null } {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return { items, nextCursor: rows.length > limit && last ? encodeCursor(last) : null };
}
