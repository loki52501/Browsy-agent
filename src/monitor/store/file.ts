// The telemetry store on disk, under the data folder, so traces survive a restart without a database.
// telemetry.jsonl is an append-only log of spans, metric points, summaries and payload index entries,
// replayed into memory on open. payloads.jsonl holds the large parts; only their index is kept in
// memory, and a payload is read from disk when asked for. Retention rewrites both files.
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync, appendFileSync } from 'node:fs';
import { appendFile, open, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { MetricPoint, SpanRecord, TraceSummary } from '../model.ts';
import { createMemoryTelemetry, type PayloadShelf, type StoredPayload } from './memory.ts';
import type { TelemetryStore } from './TelemetryStore.ts';

type IndexEntry = { id: string; at: number; len: number; c: number; bytes: number };
/** `o`: a span's start record, so a reader of the file sees a run while it runs. */
type LogLine = { s: SpanRecord } | { o: SpanRecord } | { m: MetricPoint } | { u: TraceSummary } | { p: IndexEntry };

const lineOf = (entry: LogLine): string => JSON.stringify(entry) + '\n';

/** Lines of a log written by this store. A line cut short by a crash, or damaged, is skipped. */
function readLines(file: string): LogLine[] {
  if (!existsSync(file)) return [];
  const text = readFileSync(file, 'utf8');
  if (text.length > 0 && !text.endsWith('\n')) appendFileSync(file, '\n');
  const out: LogLine[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as LogLine);
    } catch {
      // Telemetry is not the source of truth: a damaged line costs that one record, never the start.
    }
  }
  return out;
}

export function createFileTelemetry(dir: string): TelemetryStore {
  mkdirSync(dir, { recursive: true });
  const logPath = join(dir, 'telemetry.jsonl');
  const payloadPath = join(dir, 'payloads.jsonl');
  if (!existsSync(payloadPath)) writeFileSync(payloadPath, '');
  const index = new Map<string, IndexEntry>();
  let payloadSize = statSync(payloadPath).size;

  /** Every write to the two files runs here, one after another, so offsets stay right. */
  let chain: Promise<void> = Promise.resolve();
  const serial = (work: () => Promise<void>): Promise<void> => {
    const run = chain.then(work);
    chain = run.catch(() => undefined);
    return run;
  };

  const readPayload = async (entry: IndexEntry): Promise<StoredPayload | null> => {
    const handle = await open(payloadPath, 'r');
    try {
      const buffer = Buffer.alloc(entry.len);
      await handle.read(buffer, 0, entry.len, entry.at);
      const parsed = JSON.parse(buffer.toString('utf8')) as StoredPayload;
      return parsed.spanId === entry.id ? { ...parsed, createdAt: entry.c } : null;
    } catch {
      return null;
    } finally {
      await handle.close();
    }
  };

  const shelf: PayloadShelf = {
    put(payloads) {
      if (payloads.length === 0) return Promise.resolve();
      return serial(async () => {
        const lines: string[] = [];
        const entries: string[] = [];
        for (const p of payloads) {
          const line = JSON.stringify(p);
          const len = Buffer.byteLength(line, 'utf8');
          const entry: IndexEntry = { id: p.spanId, at: payloadSize, len, c: Math.max(index.get(p.spanId)?.c ?? 0, p.createdAt), bytes: p.inputBytes + p.outputBytes };
          payloadSize += len + 1;
          index.set(p.spanId, entry);
          lines.push(line + '\n');
          entries.push(lineOf({ p: entry }));
        }
        // The payload first, then its index entry: a crash between them leaves bytes no entry points at.
        await appendFile(payloadPath, lines.join(''));
        await appendFile(logPath, entries.join(''));
      });
    },
    async get(id) {
      await chain;
      const entry = index.get(id);
      return entry ? readPayload(entry) : null;
    },
    async deleteBefore(cutoff) {
      let n = 0;
      for (const [id, entry] of index) {
        if (entry.c >= cutoff) continue;
        index.delete(id);
        n += 1;
      }
      return n;
    },
    async stats() {
      return { count: index.size, bytes: payloadSize };
    },
    async close() {
      await chain;
    },
  };

  const memory = createMemoryTelemetry(shelf);
  for (const line of readLines(logPath)) {
    if ('s' in line) memory.writeSpans([line.s]);
    else if ('o' in line) memory.writeOpened([line.o]);
    else if ('m' in line) memory.addMetrics([line.m]);
    else if ('u' in line) memory.setSummary(line.u);
    else if ('p' in line) index.set(line.p.id, line.p);
  }

  /** Rewrites both files with only what is still kept. */
  const compact = (): Promise<void> =>
    serial(async () => {
      const kept = [...index.values()].sort((a, b) => a.at - b.at);
      const tmpPayloads = `${payloadPath}.tmp`;
      const source = openSync(payloadPath, 'r');
      const chunks: Buffer[] = [];
      let size = 0;
      try {
        for (const entry of kept) {
          const buffer = Buffer.alloc(entry.len + 1, '\n');
          readSync(source, buffer, 0, entry.len, entry.at);
          index.set(entry.id, { ...entry, at: size });
          chunks.push(buffer);
          size += buffer.length;
        }
      } finally {
        closeSync(source);
      }
      await writeFile(tmpPayloads, Buffer.concat(chunks));
      const { spans, summaries, metrics, open } = memory.dump();
      const log = [
        ...open.map((o) => lineOf({ o })),
        ...spans.map((s) => lineOf({ s })),
        ...metrics.map((m) => lineOf({ m })),
        ...summaries.map((u) => lineOf({ u })),
        ...[...index.values()].map((p) => lineOf({ p })),
      ].join('');
      await writeFile(`${logPath}.tmp`, log);
      await rename(tmpPayloads, payloadPath);
      await rename(`${logPath}.tmp`, logPath);
      payloadSize = size;
    });

  return {
    ...memory,
    async write(input) {
      const opened = input.opened ?? [];
      memory.writeOpened(opened);
      const added = memory.writeSpans(input.spans);
      memory.addMetrics(input.metrics);
      await shelf.put(input.payloads.map((p) => ({ ...p, createdAt: p.createdAt ?? Date.now() })));
      const lines = [...opened.map((o) => lineOf({ o })), ...added.map((s) => lineOf({ s })), ...input.metrics.map((m) => lineOf({ m }))];
      if (lines.length > 0) await serial(() => appendFile(logPath, lines.join('')));
    },
    async upsertSummary(summary) {
      memory.setSummary(summary);
      await serial(() => appendFile(logPath, lineOf({ u: summary })));
    },
    async stats() {
      const base = await memory.stats();
      await chain;
      const logBytes = existsSync(logPath) ? (await stat(logPath)).size : 0;
      return { ...base, bytes: logBytes + payloadSize };
    },
    async deleteBefore(cut) {
      const deleted = await memory.deleteBefore(cut);
      if (deleted.spans + deleted.payloads + deleted.metrics > 0) await compact();
      return deleted;
    },
    async close() {
      await chain;
    },
  };
}

/**
 * A store over a folder another process writes, for a viewer: re-read from the files whenever they
 * have changed, at most once a second, so a run shows while it runs and as it grows. Only reads.
 */
export function followFileTelemetry(dir: string, opts: { everyMs?: number } = {}): TelemetryStore {
  const logPath = join(dir, 'telemetry.jsonl');
  const everyMs = opts.everyMs ?? 1000;
  let current = createFileTelemetry(dir);
  let seen = existsSync(logPath) ? statSync(logPath) : null;
  let lookedAt = Date.now();
  const fresh = (): TelemetryStore => {
    if (Date.now() - lookedAt < everyMs) return current;
    lookedAt = Date.now();
    const now = existsSync(logPath) ? statSync(logPath) : null;
    if (now && (!seen || now.size !== seen.size || now.mtimeMs !== seen.mtimeMs)) {
      seen = now;
      current = createFileTelemetry(dir);
    }
    return current;
  };
  const read = <K extends keyof TelemetryStore>(key: K) => ((...args: unknown[]) => (fresh()[key] as (...a: unknown[]) => unknown)(...args)) as TelemetryStore[K];
  return {
    write: async () => undefined,
    upsertSummary: async () => undefined,
    deleteBefore: async () => ({ spans: 0, payloads: 0, metrics: 0 }),
    close: async () => undefined,
    listSpans: read('listSpans'),
    openSpans: read('openSpans'),
    querySpans: read('querySpans'),
    stats: read('stats'),
    getSpan: read('getSpan'),
    getPayload: read('getPayload'),
    getSummary: read('getSummary'),
    listSummaries: read('listSummaries'),
    listMetrics: read('listMetrics'),
  };
}
