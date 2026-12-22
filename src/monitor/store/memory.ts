// The telemetry store in memory: what the tests use, and what the file store keeps loaded.
// Values are copied in and out, so a caller changing an object never changes what was stored.
import type { MetricPoint, SpanPayload, SpanRecord, TraceSummary } from '../model.ts';
import { decodeCursor, pageOf, type TelemetryStore, type WriteTelemetryInput } from './TelemetryStore.ts';

export type StoredPayload = SpanPayload & { createdAt: number };

const copy = <T>(value: T): T => structuredClone(value);
const metricKey = (p: Pick<MetricPoint, 'name' | 'minute'>): string => `${p.name}\u0000${p.minute}`;
const byStart = (a: SpanRecord, b: SpanRecord): number => a.startedAt - b.startedAt || (a.spanId < b.spanId ? -1 : a.spanId > b.spanId ? 1 : 0);

/** The memory store plus the hooks the file store needs: what a write changed, and where payloads live. */
export interface MemoryTelemetry extends TelemetryStore {
  /** Spans written for the first time by this batch (a span already stored is skipped). */
  writeSpans(spans: SpanRecord[]): SpanRecord[];
  /** Start records of spans not finished yet; a finished one is never opened again. */
  writeOpened(spans: SpanRecord[]): void;
  addMetrics(points: MetricPoint[]): void;
  setSummary(summary: TraceSummary): void;
  dump(): { spans: SpanRecord[]; summaries: TraceSummary[]; metrics: MetricPoint[]; open: SpanRecord[] };
}

/** `payloads` keeps payloads in memory; the file store passes its own on-disk index instead. */
export function createMemoryTelemetry(payloads: PayloadShelf = memoryShelf()): MemoryTelemetry {
  const spans = new Map<string, SpanRecord>();
  const byTrace = new Map<string, SpanRecord[]>();
  const summaries = new Map<string, TraceSummary>();
  const metrics = new Map<string, MetricPoint>();
  const open = new Map<string, SpanRecord>();

  const writeOpened = (input: SpanRecord[]): void => {
    for (const span of input) if (!spans.has(span.spanId)) open.set(span.spanId, copy(span));
  };
  const writeSpans = (input: SpanRecord[]): SpanRecord[] => {
    const added: SpanRecord[] = [];
    for (const span of input) {
      open.delete(span.spanId);
      if (spans.has(span.spanId)) continue;
      const stored = copy(span);
      spans.set(span.spanId, stored);
      const list = byTrace.get(span.traceId);
      if (list) list.push(stored);
      else byTrace.set(span.traceId, [stored]);
      added.push(stored);
    }
    return added;
  };
  const addMetrics = (points: MetricPoint[]): void => {
    for (const p of points) {
      const prev = metrics.get(metricKey(p));
      if (prev) {
        prev.value += p.value;
        prev.count += p.count;
      } else {
        metrics.set(metricKey(p), { ...p });
      }
    }
  };
  const setSummary = (summary: TraceSummary): void => void summaries.set(summary.traceId, copy(summary));

  return {
    writeSpans,
    writeOpened,
    addMetrics,
    setSummary,
    dump: () => ({ spans: [...spans.values()], summaries: [...summaries.values()], metrics: [...metrics.values()], open: [...open.values()] }),

    async write(input: WriteTelemetryInput) {
      writeOpened(input.opened ?? []);
      writeSpans(input.spans);
      await payloads.put(input.payloads.map((p) => ({ ...p, createdAt: p.createdAt ?? Date.now() })));
      addMetrics(input.metrics);
    },
    async openSpans(traceId) {
      return copy([...open.values()].filter((s) => traceId === undefined || s.traceId === traceId).sort(byStart));
    },
    async listSpans(traceId) {
      return copy([...(byTrace.get(traceId) ?? [])].sort(byStart));
    },
    async querySpans(q) {
      const kinds = q.kinds && q.kinds.length > 0 ? new Set(q.kinds) : null;
      const found = [...spans.values()].filter((s) => s.startedAt >= q.from && s.startedAt < q.to && (!kinds || kinds.has(s.kind)));
      return copy(found.sort(byStart).slice(0, q.limit));
    },
    async stats() {
      const oldest = [...spans.values()].reduce<number | null>((min, s) => (min === null || s.startedAt < min ? s.startedAt : min), null);
      const shelf = await payloads.stats();
      return {
        spans: spans.size,
        payloads: shelf.count,
        summaries: summaries.size,
        bytes: shelf.bytes + JSON.stringify([...spans.values(), ...summaries.values()]).length,
        oldestSpan: oldest,
      };
    },
    async getSpan(spanId) {
      const span = spans.get(spanId);
      return span ? copy(span) : null;
    },
    async getPayload(id) {
      const stored = await payloads.get(id);
      if (!stored) return null;
      const { createdAt: _createdAt, ...payload } = stored;
      return payload;
    },
    async upsertSummary(summary) {
      setSummary(summary);
    },
    async getSummary(traceId) {
      const summary = summaries.get(traceId);
      return summary ? copy(summary) : null;
    },
    async listSummaries(q) {
      const words = q.q?.toLowerCase();
      const cursor = decodeCursor(q.cursor);
      const rows = [...summaries.values()]
        .filter(
          (s) =>
            s.startedAt >= q.from &&
            s.startedAt < q.to &&
            (!q.status || s.status === q.status) &&
            (!q.channel || s.channel === q.channel) &&
            (!q.codeVersion || s.codeVersion === q.codeVersion) &&
            (!q.settingsHash || s.settingsHash === q.settingsHash) &&
            (!words || s.goal.toLowerCase().includes(words)) &&
            (!cursor || s.startedAt < cursor.startedAt || (s.startedAt === cursor.startedAt && s.traceId < cursor.traceId)),
        )
        .sort((a, b) => b.startedAt - a.startedAt || (b.traceId < a.traceId ? -1 : b.traceId > a.traceId ? 1 : 0));
      return pageOf(copy(rows.slice(0, q.limit + 1)), q.limit);
    },
    async listMetrics({ from, to }) {
      return [...metrics.values()]
        .filter((p) => p.minute >= from && p.minute < to)
        .sort((a, b) => a.minute - b.minute || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        .map((p) => ({ ...p }));
    },
    async deleteBefore(cut) {
      let spanCount = 0;
      for (const [id, s] of spans) {
        if (s.startedAt >= cut.spans.getTime()) continue;
        spans.delete(id);
        const list = byTrace.get(s.traceId) ?? [];
        const rest = list.filter((x) => x.spanId !== id);
        if (rest.length > 0) byTrace.set(s.traceId, rest);
        else byTrace.delete(s.traceId);
        spanCount += 1;
      }
      const payloadCount = await payloads.deleteBefore(cut.payloads.getTime());
      let metricCount = 0;
      for (const [key, p] of metrics) {
        if (p.minute >= cut.metrics.getTime()) continue;
        metrics.delete(key);
        metricCount += 1;
      }
      return { spans: spanCount, payloads: payloadCount, metrics: metricCount };
    },
    async close() {
      await payloads.close();
    },
  };
}

/** Where payloads are kept: in memory, or on disk behind an index (the file store). */
export interface PayloadShelf {
  /** A payload id written again keeps the later of the two creation times. */
  put(payloads: StoredPayload[]): Promise<void>;
  get(id: string): Promise<StoredPayload | null>;
  deleteBefore(cutoff: number): Promise<number>;
  stats(): Promise<{ count: number; bytes: number }>;
  close(): Promise<void>;
}

function memoryShelf(): PayloadShelf {
  const shelf = new Map<string, StoredPayload>();
  return {
    async put(payloads) {
      for (const p of payloads) {
        const prev = shelf.get(p.spanId);
        shelf.set(p.spanId, copy({ ...p, createdAt: Math.max(prev?.createdAt ?? 0, p.createdAt) }));
      }
    },
    async get(id) {
      const stored = shelf.get(id);
      return stored ? copy(stored) : null;
    },
    async deleteBefore(cutoff) {
      let n = 0;
      for (const [id, p] of shelf) {
        if (p.createdAt >= cutoff) continue;
        shelf.delete(id);
        n += 1;
      }
      return n;
    },
    async stats() {
      let bytes = 0;
      for (const p of shelf.values()) bytes += p.inputBytes + p.outputBytes;
      return { count: shelf.size, bytes };
    },
    async close() {},
  };
}
