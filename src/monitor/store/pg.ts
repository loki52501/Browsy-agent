// The telemetry store in Postgres, ported from CATScan's pgTelemetry.ts and migration 006 (without its
// per-user columns: Browsy has one owner). Loaded only when DATABASE_URL is set; `pg` is optional and
// imported here alone, at run time, so nothing else in Browsy needs it. Writes are idempotent so a
// retried batch never doubles a row: a span already stored is skipped, a payload is touched (a shared
// prompt blob stays alive while calls use it), and metric points of the same name and minute add up.
import type { MetricPoint, SpanLayer, SpanPayload, SpanRecord, SpanStatus, TraceSummary } from '../model.ts';
import { decodeCursor, pageOf, type TelemetryStore, type WriteTelemetryInput } from './TelemetryStore.ts';

type Row = Record<string, unknown>;
type Query = (text: string, values?: unknown[]) => Promise<{ rows: Row[]; rowCount: number | null }>;
type PgModule = { default?: PgModule; Pool: new (opts: { connectionString: string }) => { query: Query; end(): Promise<void> } };

/** Rows per INSERT: 24 span columns x 400 rows stays far under Postgres's 65,535 parameters. */
const CHUNK = 400;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS trace_spans (
  span_id TEXT PRIMARY KEY, trace_id TEXT NOT NULL, parent_span_id TEXT, kind TEXT NOT NULL, layer TEXT NOT NULL,
  name TEXT NOT NULL, agent TEXT NOT NULL, phase TEXT NOT NULL, status TEXT NOT NULL, error TEXT,
  started_at TIMESTAMPTZ NOT NULL, duration_ms INTEGER NOT NULL, self_ms INTEGER NOT NULL, model TEXT, provider_id TEXT,
  input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER,
  cost_usd DOUBLE PRECISION, site TEXT, attrs JSONB NOT NULL DEFAULT '{}'::jsonb, has_payload BOOLEAN NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS trace_spans_trace_idx ON trace_spans (trace_id, started_at);
CREATE INDEX IF NOT EXISTS trace_spans_started_idx ON trace_spans (started_at);
CREATE INDEX IF NOT EXISTS trace_spans_kind_idx ON trace_spans (kind, started_at);
CREATE TABLE IF NOT EXISTS trace_payloads (
  span_id TEXT PRIMARY KEY, trace_id TEXT NOT NULL DEFAULT '', input JSONB, output JSONB,
  input_bytes INTEGER NOT NULL DEFAULT 0, output_bytes INTEGER NOT NULL DEFAULT 0, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS trace_payloads_created_idx ON trace_payloads (created_at);
CREATE TABLE IF NOT EXISTS trace_summaries (
  trace_id TEXT PRIMARY KEY, task_id TEXT, channel TEXT, status TEXT NOT NULL, started_at TIMESTAMPTZ NOT NULL,
  ended_at TIMESTAMPTZ, code_version TEXT NOT NULL DEFAULT '', settings_hash TEXT NOT NULL DEFAULT '',
  wall_ms INTEGER NOT NULL DEFAULT 0, cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0, summary JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS trace_summaries_started_idx ON trace_summaries (started_at);
CREATE TABLE IF NOT EXISTS monitor_metrics (
  name TEXT NOT NULL, minute TIMESTAMPTZ NOT NULL, value DOUBLE PRECISION NOT NULL DEFAULT 0,
  count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (name, minute)
);
CREATE INDEX IF NOT EXISTS monitor_metrics_minute_idx ON monitor_metrics (minute);
`;

const ms = (value: unknown): number => (value instanceof Date ? value.getTime() : Date.parse(String(value)));
const json = (value: unknown): string | null => (value === undefined ? null : JSON.stringify(value));

function placeholders(rows: number, cols: number, casts: Record<number, string> = {}): string {
  const out: string[] = [];
  for (let r = 0; r < rows; r++) {
    const cells: string[] = [];
    for (let c = 0; c < cols; c++) cells.push(`$${r * cols + c + 1}${casts[c] ?? ''}`);
    out.push(`(${cells.join(', ')})`);
  }
  return out.join(', ');
}

function chunks<T>(items: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += CHUNK) out.push(items.slice(i, i + CHUNK));
  return out;
}

const SPAN_COLUMNS = `span_id, trace_id, parent_span_id, kind, layer, name, agent, phase, status, error,
  started_at, duration_ms, self_ms, model, provider_id, input_tokens, output_tokens,
  cache_read_tokens, cache_write_tokens, cost_usd, site, attrs, has_payload`;

function spanValues(s: SpanRecord): unknown[] {
  return [
    s.spanId, s.traceId, s.parentSpanId, s.kind, s.layer, s.name, s.agent, s.phase, s.status, s.error,
    new Date(s.startedAt), Math.round(s.durationMs), Math.round(s.selfMs), s.model, s.providerId,
    s.tokens?.input ?? null, s.tokens?.output ?? null, s.tokens?.cacheRead ?? null, s.tokens?.cacheWrite ?? null,
    s.costUsd, s.site, JSON.stringify(s.attrs ?? {}), s.hasPayload,
  ];
}

export function mapSpan(row: Row): SpanRecord {
  const text = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
  return {
    spanId: String(row.span_id),
    traceId: String(row.trace_id),
    parentSpanId: text(row.parent_span_id),
    kind: row.kind as SpanRecord['kind'],
    layer: row.layer as SpanLayer,
    name: String(row.name),
    agent: String(row.agent),
    phase: row.phase as SpanRecord['phase'],
    status: row.status as SpanStatus,
    error: text(row.error),
    startedAt: ms(row.started_at),
    durationMs: Number(row.duration_ms),
    selfMs: Number(row.self_ms),
    model: text(row.model),
    providerId: text(row.provider_id),
    tokens:
      row.input_tokens === null || row.input_tokens === undefined
        ? null
        : { input: Number(row.input_tokens), output: Number(row.output_tokens ?? 0), cacheRead: Number(row.cache_read_tokens ?? 0), cacheWrite: Number(row.cache_write_tokens ?? 0) },
    costUsd: row.cost_usd === null || row.cost_usd === undefined ? null : Number(row.cost_usd),
    site: text(row.site),
    attrs: (row.attrs ?? {}) as Record<string, unknown>,
    hasPayload: Boolean(row.has_payload),
  };
}

function mapPayload(row: Row): SpanPayload {
  return {
    spanId: String(row.span_id),
    traceId: String(row.trace_id),
    input: row.input ?? null,
    output: row.output ?? null,
    inputBytes: Number(row.input_bytes),
    outputBytes: Number(row.output_bytes),
  };
}

/** Metric points of one batch merged by name and minute: one INSERT may touch a row only once. */
function mergeMetrics(points: MetricPoint[]): MetricPoint[] {
  const merged = new Map<string, MetricPoint>();
  for (const p of points) {
    const key = `${p.name}\u0000${p.minute}`;
    const prev = merged.get(key);
    merged.set(key, prev ? { ...prev, value: prev.value + p.value, count: prev.count + p.count } : { ...p });
  }
  return [...merged.values()];
}

/** The last write of a payload id in a batch wins: one INSERT may touch a row only once. */
function lastPayloadById(payloads: WriteTelemetryInput['payloads']): WriteTelemetryInput['payloads'] {
  return [...new Map(payloads.map((p) => [p.spanId, p])).values()];
}

/** Connects, creates the tables if they are missing, and returns the store. */
export async function createPgTelemetry(connectionString: string): Promise<TelemetryStore> {
  // A variable, so the type checker does not look for `pg`: it is optional and may not be installed.
  const name = 'pg';
  let loaded: PgModule;
  try {
    loaded = (await import(name)) as PgModule;
  } catch {
    throw new Error('DATABASE_URL is set, so CATScan stores telemetry in Postgres, but the optional "pg" package is not installed. Run: npm install pg');
  }
  const pg = loaded.Pool ? loaded : (loaded.default ?? loaded);
  const pool = new pg.Pool({ connectionString });
  const query: Query = (text, values) => pool.query(text, values);
  await query(SCHEMA);
  return pgTelemetry(query, () => pool.end());
}

export function pgTelemetry(query: Query, end: () => Promise<void> = async () => undefined): TelemetryStore {
  // Start records live in this process only: they matter while a run runs, and only its own process writes it.
  const open = new Map<string, SpanRecord>();
  return {
    openSpans: async (traceId) => [...open.values()].filter((s) => traceId === undefined || s.traceId === traceId).sort((a, b) => a.startedAt - b.startedAt),
    write: async (input) => {
      for (const span of input.opened ?? []) open.set(span.spanId, span);
      for (const span of input.spans) open.delete(span.spanId);
      for (const batch of chunks(input.spans)) {
        await query(
          `INSERT INTO trace_spans (${SPAN_COLUMNS}) VALUES ${placeholders(batch.length, 23, { 21: '::jsonb' })}
           ON CONFLICT (span_id) DO NOTHING`,
          batch.flatMap(spanValues),
        );
      }
      for (const batch of chunks(lastPayloadById(input.payloads))) {
        await query(
          `INSERT INTO trace_payloads (span_id, trace_id, input, output, input_bytes, output_bytes, created_at)
           VALUES ${placeholders(batch.length, 7, { 2: '::jsonb', 3: '::jsonb' })}
           ON CONFLICT (span_id) DO UPDATE SET created_at = GREATEST(trace_payloads.created_at, EXCLUDED.created_at)`,
          batch.flatMap((p) => [p.spanId, p.traceId, json(p.input), json(p.output), p.inputBytes, p.outputBytes, new Date(p.createdAt ?? Date.now())]),
        );
      }
      for (const batch of chunks(mergeMetrics(input.metrics))) {
        await query(
          `INSERT INTO monitor_metrics (name, minute, value, count) VALUES ${placeholders(batch.length, 4)}
           ON CONFLICT (name, minute) DO UPDATE
             SET value = monitor_metrics.value + EXCLUDED.value, count = monitor_metrics.count + EXCLUDED.count`,
          batch.flatMap((p) => [p.name, new Date(p.minute), p.value, p.count]),
        );
      }
    },

    listSpans: async (traceId) => {
      const res = await query('SELECT * FROM trace_spans WHERE trace_id = $1 ORDER BY started_at, span_id', [traceId]);
      return res.rows.map(mapSpan);
    },

    querySpans: async (q) => {
      const values: unknown[] = [new Date(q.from), new Date(q.to)];
      let kinds = '';
      if (q.kinds && q.kinds.length > 0) {
        values.push(q.kinds);
        kinds = ` AND kind = ANY($${values.length}::text[])`;
      }
      values.push(q.limit);
      const res = await query(
        `SELECT * FROM trace_spans WHERE started_at >= $1 AND started_at < $2${kinds} ORDER BY started_at, span_id LIMIT $${values.length}`,
        values,
      );
      return res.rows.map(mapSpan);
    },

    stats: async () => {
      const tables = ['trace_spans', 'trace_payloads', 'trace_summaries', 'monitor_metrics'];
      const res = await query(
        tables.map((t) => `SELECT '${t}' AS name, count(*)::bigint AS rows, pg_total_relation_size('${t}') AS bytes FROM ${t}`).join(' UNION ALL '),
      );
      const of = (t: string) => res.rows.find((r) => r.name === t);
      const oldest = await query('SELECT min(started_at) AS t FROM trace_spans');
      return {
        spans: Number(of('trace_spans')?.rows ?? 0),
        payloads: Number(of('trace_payloads')?.rows ?? 0),
        summaries: Number(of('trace_summaries')?.rows ?? 0),
        bytes: res.rows.reduce((n, r) => n + Number(r.bytes ?? 0), 0),
        oldestSpan: oldest.rows[0]?.t ? ms(oldest.rows[0].t) : null,
      };
    },

    getSpan: async (spanId) => {
      const res = await query('SELECT * FROM trace_spans WHERE span_id = $1', [spanId]);
      return res.rows[0] ? mapSpan(res.rows[0]) : null;
    },

    getPayload: async (id) => {
      const res = await query('SELECT * FROM trace_payloads WHERE span_id = $1', [id]);
      return res.rows[0] ? mapPayload(res.rows[0]) : null;
    },

    upsertSummary: async (s) => {
      await query(
        `INSERT INTO trace_summaries
           (trace_id, task_id, channel, status, started_at, ended_at, code_version, settings_hash, wall_ms, cost_usd, summary, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, now())
         ON CONFLICT (trace_id) DO UPDATE SET
           task_id = EXCLUDED.task_id, channel = EXCLUDED.channel, status = EXCLUDED.status,
           started_at = EXCLUDED.started_at, ended_at = EXCLUDED.ended_at, code_version = EXCLUDED.code_version,
           settings_hash = EXCLUDED.settings_hash, wall_ms = EXCLUDED.wall_ms, cost_usd = EXCLUDED.cost_usd,
           summary = EXCLUDED.summary, updated_at = now()`,
        [
          s.traceId, s.taskId, s.channel, s.status, new Date(s.startedAt), s.endedAt === null ? null : new Date(s.endedAt),
          s.codeVersion, s.settingsHash, Math.round(s.wallMs), s.costUsd, JSON.stringify(s),
        ],
      );
    },

    getSummary: async (traceId) => {
      const res = await query('SELECT summary FROM trace_summaries WHERE trace_id = $1', [traceId]);
      return res.rows[0] ? (res.rows[0].summary as TraceSummary) : null;
    },

    listSummaries: async (q) => {
      const where = ['started_at >= $1', 'started_at < $2'];
      const values: unknown[] = [new Date(q.from), new Date(q.to)];
      const add = (sql: string, value: unknown) => {
        values.push(value);
        where.push(sql.replace('?', `$${values.length}`));
      };
      if (q.status) add('status = ?', q.status);
      if (q.channel) add('channel = ?', q.channel);
      if (q.codeVersion) add('code_version = ?', q.codeVersion);
      if (q.settingsHash) add('settings_hash = ?', q.settingsHash);
      if (q.q) add("summary->>'goal' ILIKE ?", `%${q.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
      const cursor = decodeCursor(q.cursor);
      if (cursor) {
        values.push(new Date(cursor.startedAt), cursor.traceId);
        where.push(`(started_at, trace_id) < ($${values.length - 1}, $${values.length})`);
      }
      values.push(q.limit + 1);
      const res = await query(
        `SELECT summary FROM trace_summaries WHERE ${where.join(' AND ')} ORDER BY started_at DESC, trace_id DESC LIMIT $${values.length}`,
        values,
      );
      return pageOf(res.rows.map((r) => r.summary as TraceSummary), q.limit);
    },

    listMetrics: async ({ from, to }) => {
      const res = await query('SELECT name, minute, value, count FROM monitor_metrics WHERE minute >= $1 AND minute < $2 ORDER BY minute, name', [
        new Date(from),
        new Date(to),
      ]);
      return res.rows.map((r) => ({ name: String(r.name), minute: ms(r.minute), value: Number(r.value), count: Number(r.count) }));
    },

    deleteBefore: async (cut) => {
      const spans = await query('DELETE FROM trace_spans WHERE started_at < $1', [cut.spans]);
      const payloads = await query('DELETE FROM trace_payloads WHERE created_at < $1', [cut.payloads]);
      const metrics = await query('DELETE FROM monitor_metrics WHERE minute < $1', [cut.metrics]);
      return { spans: spans.rowCount ?? 0, payloads: payloads.rowCount ?? 0, metrics: metrics.rowCount ?? 0 };
    },

    close: end,
  };
}
