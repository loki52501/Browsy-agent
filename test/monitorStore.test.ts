import { existsSync } from 'node:fs';
// The behaviour every telemetry store must show, ported from the CATS app's telemetryStore tests and run
// against the memory store and the file store; plus the file store surviving a reopen, and the event-log tap.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import type { TaskId } from '../src/contracts.ts';
import { MetricBuffer } from '../src/monitor/metrics.ts';
import type { SpanRecord, TraceSummary } from '../src/monitor/model.ts';
import { createFileTelemetry } from '../src/monitor/store/file.ts';
import { createMemoryTelemetry } from '../src/monitor/store/memory.ts';
import { createPgTelemetry } from '../src/monitor/store/pg.ts';
import type { TelemetryStore } from '../src/monitor/store/TelemetryStore.ts';
import { traceEventStore } from '../src/monitor/taps/store.ts';
import { Tracer } from '../src/monitor/tracer.ts';
import { openStore } from '../src/store.ts';

const DAY = 24 * 3600 * 1000;
const dirs: string[] = [];
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'browsy-telemetry-'));
  dirs.push(dir);
  return dir;
};
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function span(over: Partial<SpanRecord> = {}): SpanRecord {
  return {
    spanId: randomUUID(),
    traceId: 'trace-1',
    parentSpanId: null,
    kind: 'llm',
    layer: 'ai',
    name: 'loop',
    agent: 'Cheapest flight',
    phase: 'answer',
    status: 'ok',
    error: null,
    startedAt: Date.UTC(2026, 11, 8, 10, 0, 0, 250),
    durationMs: 1200,
    selfMs: 1200,
    model: 'claude-opus-5-5',
    providerId: 'anthropic',
    tokens: { input: 1000, output: 200, cacheRead: 5000, cacheWrite: 0 },
    costUsd: 0.0123,
    site: null,
    attrs: { stop: 'tool' },
    hasPayload: true,
    ...over,
  };
}

function summary(over: Partial<TraceSummary> = {}): TraceSummary {
  return {
    traceId: 'trace-1',
    taskId: 'trace-1',
    channel: 'telegram',
    goal: 'Which theater has seats',
    status: 'done',
    startedAt: Date.UTC(2026, 11, 8, 10, 0, 0),
    endedAt: Date.UTC(2026, 11, 8, 10, 2, 0),
    wallMs: 120_000,
    workMs: 150_000,
    queueMs: 0,
    firstUpdateMs: 8_000,
    answerMs: 118_000,
    ownerWaitMs: 0,
    layerMs: { channel: 1_000, ai: 90_000, tools: 50_000, store: 2_000, owner: 0, runner: 7_000 },
    llmCalls: 14,
    toolCalls: 31,
    toolErrors: 2,
    tokens: { input: 10_000, output: 2_000, cacheRead: 50_000, cacheWrite: 0 },
    costUsd: 0.19,
    afterAnswerCostUsd: 0, unpricedCalls: 0,
    turns: 4,
    agents: 3,
    scripts: 1,
    anomalies: 1,
    waits: 0,
    codeVersion: '72afffc',
    settingsHash: 'abc',
    settings: { lead: { endpoint: 'anthropic', model: 'claude-opus-5-5' } },
    ...over,
  };
}

function telemetryContract(name: string, connect: () => TelemetryStore | Promise<TelemetryStore>) {
  const open = async (): Promise<TelemetryStore> => connect();
  describe(`${name}: telemetry store`, () => {
    test('round-trips spans, sorted by start, and leaves a span written twice as one row', async () => {
      const store = await open();
      const traceId = randomUUID();
      const later = span({ traceId, startedAt: Date.UTC(2026, 11, 8, 10, 0, 5), kind: 'tool', layer: 'tools', name: 'click', model: null, tokens: null, costUsd: null, site: 'fandango.com', hasPayload: false, status: 'error', error: 'stale_ref' });
      const first = span({ traceId });
      const child = span({ traceId, parentSpanId: first.spanId, kind: 'engine', layer: 'tools', name: 'observe', startedAt: first.startedAt + 10, durationMs: 40, selfMs: 40, model: null, tokens: null, costUsd: null, attrs: {}, hasPayload: false });
      await store.write({ spans: [later, first, child], payloads: [], metrics: [] });
      await store.write({ spans: [first], payloads: [], metrics: [] });

      assert.deepEqual(await store.listSpans(traceId), [first, child, later]);
      assert.deepEqual(await store.getSpan(later.spanId), later);
      assert.equal(await store.getSpan('missing'), null);
      assert.deepEqual(await store.listSpans('other-trace'), []);
    });

    test('round-trips payloads, including a shared blob refreshed by a later write', async () => {
      const store = await open();
      const s = span({ traceId: randomUUID() });
      const payload = { spanId: s.spanId, traceId: s.traceId, input: { system: { blob: 'sha256:aa' }, messages: [{ role: 'user', text: 'Find seats' }] }, output: { text: 'Opening the page', calls: [] }, inputBytes: 3000, outputBytes: 40 };
      const blob = { spanId: 'sha256:aa', traceId: '', input: 'You are Browsy.', output: null, inputBytes: 20, outputBytes: 0 };
      await store.write({ spans: [s], payloads: [payload, { ...blob, createdAt: Date.now() - 20 * DAY }], metrics: [] });

      assert.deepEqual(await store.getPayload(s.spanId), payload);
      assert.deepEqual(await store.getPayload('sha256:aa'), blob);
      assert.equal(await store.getPayload('missing'), null);

      // Used again today: the blob outlives a 14-day cut although it was first written 20 days ago.
      await store.write({ spans: [], payloads: [blob], metrics: [] });
      await store.deleteBefore({ spans: new Date(0), payloads: new Date(Date.now() - 14 * DAY), metrics: new Date(0) });
      assert.deepEqual(await store.getPayload('sha256:aa'), blob);
    });

    test('adds metric points of the same name and minute together', async () => {
      const store = await open();
      const minute = Date.UTC(2031, 0, 1, 12, 0);
      const metric = `store.append.${randomUUID()}`;
      await store.write({ spans: [], payloads: [], metrics: [{ name: metric, minute, value: 12, count: 3 }] });
      await store.write({ spans: [], payloads: [], metrics: [{ name: metric, minute, value: 8, count: 1 }, { name: metric, minute: minute + 60_000, value: 1, count: 1 }] });

      const points = (await store.listMetrics({ from: minute, to: minute + 120_000 })).filter((p) => p.name === metric);
      assert.deepEqual(points, [
        { name: metric, minute, value: 20, count: 4 },
        { name: metric, minute: minute + 60_000, value: 1, count: 1 },
      ]);
      assert.equal((await store.listMetrics({ from: minute, to: minute + 60_000 })).filter((p) => p.name === metric).length, 1);
    });

    test('upserts summaries: a later write for the same trace replaces the first', async () => {
      const store = await open();
      const traceId = randomUUID();
      await store.upsertSummary(summary({ traceId, taskId: traceId, status: 'running' }));
      const final = summary({ traceId, taskId: traceId, status: 'done', costUsd: 0.25 });
      await store.upsertSummary(final);
      assert.deepEqual(await store.getSummary(traceId), final);
      assert.equal(await store.getSummary('missing'), null);
    });

    test('lists summaries newest first, filtered, a page at a time', async () => {
      const store = await open();
      const base = Date.UTC(2032, 5, 1, 9, 0);
      const tag = randomUUID().slice(0, 8);
      const rows = [0, 1, 2, 3, 4].map((i) =>
        summary({
          traceId: `${tag}-${i}`,
          taskId: null,
          startedAt: base + i * 60_000,
          status: i === 2 ? 'failed' : 'done',
          channel: i % 2 === 0 ? 'telegram' : 'phone',
          codeVersion: i < 3 ? 'v1' : 'v2',
          goal: i === 4 ? `Book a ${tag} court` : 'Find seats',
        }),
      );
      for (const r of rows) await store.upsertSummary(r);
      const range = { from: base, to: base + 5 * 60_000 };

      const first = await store.listSummaries({ ...range, limit: 2 });
      assert.deepEqual(first.items.map((s) => s.traceId), [`${tag}-4`, `${tag}-3`]);
      const second = await store.listSummaries({ ...range, limit: 2, cursor: first.nextCursor });
      assert.deepEqual(second.items.map((s) => s.traceId), [`${tag}-2`, `${tag}-1`]);
      const third = await store.listSummaries({ ...range, limit: 2, cursor: second.nextCursor });
      assert.deepEqual(third.items.map((s) => s.traceId), [`${tag}-0`]);
      assert.equal(third.nextCursor, null);

      assert.deepEqual((await store.listSummaries({ ...range, limit: 10, status: 'failed' })).items.map((s) => s.traceId), [`${tag}-2`]);
      assert.equal((await store.listSummaries({ ...range, limit: 10, channel: 'phone' })).items.length, 2);
      assert.equal((await store.listSummaries({ ...range, limit: 10, codeVersion: 'v2' })).items.length, 2);
      assert.deepEqual((await store.listSummaries({ ...range, limit: 10, q: tag.toUpperCase() })).items.map((s) => s.traceId), [`${tag}-4`]);
      assert.deepEqual((await store.listSummaries({ from: base + 60_000, to: base + 120_000, limit: 10 })).items.map((s) => s.traceId), [`${tag}-1`]);
    });

    test('retention deletes spans, payloads and metrics by age and keeps summaries', async () => {
      const store = await open();
      const traceId = randomUUID();
      const now = Date.now();
      const old = span({ traceId, startedAt: now - 200 * DAY });
      const recent = span({ traceId, startedAt: now - DAY });
      const metric = `gauge.${randomUUID()}`;
      const oldMinute = Math.floor((now - 40 * DAY) / 60_000) * 60_000;
      const newMinute = Math.floor((now - DAY) / 60_000) * 60_000;
      await store.write({
        spans: [old, recent],
        payloads: [
          { spanId: old.spanId, traceId, input: 'old prompt', output: null, inputBytes: 10, outputBytes: 0, createdAt: now - 20 * DAY },
          { spanId: recent.spanId, traceId, input: 'new prompt', output: null, inputBytes: 10, outputBytes: 0, createdAt: now - DAY },
        ],
        metrics: [
          { name: metric, minute: oldMinute, value: 1, count: 1 },
          { name: metric, minute: newMinute, value: 2, count: 1 },
        ],
      });
      await store.upsertSummary(summary({ traceId, taskId: traceId, startedAt: now - 200 * DAY }));

      const deleted = await store.deleteBefore({ spans: new Date(now - 180 * DAY), payloads: new Date(now - 14 * DAY), metrics: new Date(now - 30 * DAY) });

      assert.ok(deleted.spans >= 1 && deleted.payloads >= 1 && deleted.metrics >= 1);
      assert.deepEqual((await store.listSpans(traceId)).map((s) => s.spanId), [recent.spanId]);
      assert.equal(await store.getPayload(old.spanId), null);
      assert.equal((await store.getPayload(recent.spanId))?.input, 'new prompt');
      assert.deepEqual((await store.listMetrics({ from: oldMinute, to: now })).filter((p) => p.name === metric).map((p) => p.value), [2]);
      assert.notEqual(await store.getSummary(traceId), null);
    });

    test('queries spans by time range and kind, oldest first, up to a limit', async () => {
      const store = await open();
      const base = Date.UTC(2033, 0, 1, 8, 0);
      const traceId = randomUUID();
      const spans = [0, 1, 2, 3].map((i) => span({ traceId, startedAt: base + i * 1000, kind: i % 2 === 0 ? 'llm' : 'tool', layer: i % 2 === 0 ? 'ai' : 'tools', name: `s${i}` }));
      await store.write({ spans: [...spans].reverse(), payloads: [], metrics: [] });
      const range = { from: base, to: base + 4000 };
      assert.deepEqual((await store.querySpans({ ...range, limit: 10 })).map((s) => s.name), ['s0', 's1', 's2', 's3']);
      assert.deepEqual((await store.querySpans({ ...range, kinds: ['tool'], limit: 10 })).map((s) => s.name), ['s1', 's3']);
      assert.deepEqual((await store.querySpans({ ...range, limit: 2 })).map((s) => s.name), ['s0', 's1']);
      assert.deepEqual((await store.querySpans({ from: base + 1000, to: base + 2000, limit: 10 })).map((s) => s.name), ['s1']);
    });

    test('reports its size and counts', async () => {
      const store = await open();
      await store.write({ spans: [span({ traceId: randomUUID() })], payloads: [], metrics: [] });
      const stats = await store.stats();
      assert.ok(stats.spans >= 1);
      assert.ok(stats.bytes > 0);
      assert.notEqual(stats.oldestSpan, null);
    });
  });
}

telemetryContract('memory', () => createMemoryTelemetry());
telemetryContract('file', () => createFileTelemetry(tempDir()));
// Postgres needs a database to write to (and `npm install pg`): set TEST_DATABASE_URL to run the same contract there.
const testDatabase = process.env.TEST_DATABASE_URL?.trim();
if (testDatabase) telemetryContract('postgres', () => createPgTelemetry(testDatabase));

describe('postgres store', () => {
  test('says what to install when DATABASE_URL is set and the optional pg package is not', { skip: testDatabase || existsSync('node_modules/pg') ? 'pg is installed' : false }, async () => {
    await assert.rejects(createPgTelemetry('postgres://127.0.0.1:1/none'), /npm install pg/);
  });
});

describe('file store', () => {
  test('keeps spans, payloads, summaries and metrics across a reopen, and after retention rewrote its files', async () => {
    const dir = tempDir();
    const first = createFileTelemetry(dir);
    const now = Date.now();
    const keep = span({ traceId: 'kept', startedAt: now - DAY });
    const gone = span({ traceId: 'kept', startedAt: now - 300 * DAY });
    const minute = Math.floor(now / 60_000) * 60_000;
    await first.write({
      spans: [keep, gone],
      payloads: [
        { spanId: keep.spanId, traceId: 'kept', input: { messages: ['ünïcödé prompt'] }, output: { text: 'reply' }, inputBytes: 30, outputBytes: 10 },
        { spanId: gone.spanId, traceId: 'kept', input: 'old', output: null, inputBytes: 3, outputBytes: 0, createdAt: now - 300 * DAY },
      ],
      metrics: [{ name: 'store.append', minute, value: 3, count: 2 }],
    });
    await first.upsertSummary(summary({ traceId: 'kept', status: 'running' }));
    await first.upsertSummary(summary({ traceId: 'kept', status: 'done' }));
    await first.close();

    const second = createFileTelemetry(dir);
    assert.deepEqual((await second.listSpans('kept')).map((s) => s.spanId), [gone.spanId, keep.spanId]);
    assert.deepEqual((await second.getPayload(keep.spanId))?.input, { messages: ['ünïcödé prompt'] });
    assert.equal((await second.getSummary('kept'))?.status, 'done');
    assert.deepEqual((await second.listMetrics({ from: minute, to: minute + 60_000 })).map((p) => [p.value, p.count]), [[3, 2]]);

    await second.deleteBefore({ spans: new Date(now - 180 * DAY), payloads: new Date(now - 14 * DAY), metrics: new Date(0) });
    await second.write({ spans: [span({ traceId: 'later', startedAt: now })], payloads: [{ spanId: 'p-later', traceId: 'later', input: 'after the rewrite', output: null, inputBytes: 17, outputBytes: 0 }], metrics: [] });
    await second.close();

    const third = createFileTelemetry(dir);
    assert.deepEqual((await third.listSpans('kept')).map((s) => s.spanId), [keep.spanId]);
    assert.deepEqual((await third.getPayload(keep.spanId))?.output, { text: 'reply' });
    assert.equal(await third.getPayload(gone.spanId), null);
    assert.equal((await third.getPayload('p-later'))?.input, 'after the rewrite');
    assert.equal((await third.listSpans('later')).length, 1);
    assert.equal((await third.getSummary('kept'))?.status, 'done');
  });

  test('skips a line cut short by a crash and goes on writing after it', async () => {
    const dir = tempDir();
    const first = createFileTelemetry(dir);
    const s = span({ traceId: 'crash' });
    await first.write({ spans: [s], payloads: [], metrics: [] });
    await first.close();
    appendFileSync(join(dir, 'telemetry.jsonl'), '{"s":{"spanId":"half');
    writeFileSync(join(dir, 'unrelated.txt'), 'x');

    const second = createFileTelemetry(dir);
    const next = span({ traceId: 'crash', startedAt: s.startedAt + 1 });
    await second.write({ spans: [next], payloads: [], metrics: [] });
    await second.close();
    const third = createFileTelemetry(dir);
    assert.deepEqual((await third.listSpans('crash')).map((x) => x.spanId), [s.spanId, next.spanId]);
  });
});

describe('the event-log tap', () => {
  test('charges append time to the span it ran in, counts each method per minute, and leaves the log the same', async () => {
    const metrics = new MetricBuffer();
    const spans: SpanRecord[] = [];
    const tracer = new Tracer({ metrics, sink: (s) => void spans.push(s) });
    const choice = { endpoint: 'fake', model: 'm' };
    const inner = openStore({ defaults: { lead: choice, judge: choice } });
    const store = traceEventStore(inner, tracer);
    const seen: string[] = [];
    // A listener that appends inside an append: counted per method, charged to the span once.
    store.subscribe((event) => {
      seen.push(event.type);
      if (event.type === 'task.created') store.append({ type: 'task.started', taskId: event.taskId });
    });
    await tracer.span({ kind: 'turn', name: 'turn 1' }, async () => {
      store.append({ type: 'task.created', taskId: 't1' as TaskId, title: 'x', request: 'y', channel: { kind: 'telegram', chatId: 1 }, model: choice });
      store.events({ taskId: 't1' as TaskId });
    });
    assert.deepEqual(seen, ['task.created', 'task.started']);
    assert.equal(inner.state().tasks.get('t1' as TaskId)?.status, 'running');
    assert.equal(spans[0]?.attrs.storeCalls, 2);
    const counted = Object.fromEntries(metrics.drain().map((p) => [p.name, p.count]));
    assert.deepEqual(counted, { 'store.append': 2, 'store.events': 1 });
  });
});
