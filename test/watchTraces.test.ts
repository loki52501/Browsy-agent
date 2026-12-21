import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TaskId } from '../src/contracts.ts';
import { createMemoryTelemetry } from '../src/monitor/store/memory.ts';
import { summarize } from '../src/monitor/summary.ts';
import { agentsOf, catscanTraces } from '../src/watch/traces.ts';
import { runSpans, span, T0, writeRun } from './watchSpans.ts';

test('CATScan trace source: a task reads back as its summary and spans, an unknown task as null', async () => {
  const store = createMemoryTelemetry();
  const { task, spans } = await writeRun(store, { task: 'task-a', steps: 3, tokensPerStep: 500 });
  const traces = catscanTraces(store, { now: () => T0 + 60_000 });

  assert.equal(traces.kind, 'catscan');
  const run = await traces.getTrace(task);
  assert.ok(run);
  assert.deepEqual(new Set(run.spans.map((s) => s.spanId)), new Set(spans.map((s) => s.spanId)));
  assert.equal(run.summary.traceId, 'task-a');
  assert.equal(run.summary.toolCalls, 3);
  assert.equal(run.summary.tokens.input, 1500);
  assert.equal(run.summary.status, 'done');

  assert.equal(await traces.getTrace('nothing' as TaskId), null);
  assert.deepEqual(await traces.findings(0), []);
});

test('CATScan trace source: a span\'s payload comes from the store', async () => {
  const store = createMemoryTelemetry();
  const click = span({ kind: 'tool', hasPayload: true });
  await store.write({
    spans: [click],
    payloads: [{ spanId: click.spanId, traceId: click.traceId, input: { tool: 'click', ref: 'e4' }, output: { ok: true }, inputBytes: 30, outputBytes: 11 }],
    metrics: [],
  });
  const traces = catscanTraces(store);
  assert.deepEqual((await traces.getPayload(click.spanId))?.input, { tool: 'click', ref: 'e4' });
  assert.equal(await traces.getPayload('no-such-span'), null);
});

test('CATScan trace source: search narrows by site, status and start time, newest first', async () => {
  const store = createMemoryTelemetry();
  const shapes = [
    { task: 'old-films', site: 'films.test', at: T0 },
    { task: 'new-films', site: 'films.test', at: T0 + 2000 },
    { task: 'shop', site: 'shop.test', at: T0 + 1000 },
    { task: 'failed-films', site: 'films.test', at: T0 + 3000, status: 'error' as const },
  ];
  for (const shape of shapes) {
    const spans = runSpans({ task: shape.task, site: shape.site, steps: 2, status: shape.status }).map((s) => ({ ...s, startedAt: s.startedAt - T0 + shape.at }));
    await store.write({ spans, payloads: [], metrics: [] });
    await store.upsertSummary(summarize({ traceId: shape.task, spans, task: null, now: shape.at + 5000 }));
  }
  const traces = catscanTraces(store, { now: () => T0 + 60_000 });
  const ids = async (filter: Parameters<typeof traces.search>[0]) => (await traces.search(filter)).map((s) => s.traceId);

  assert.deepEqual(await ids({}), ['failed-films', 'new-films', 'shop', 'old-films']);
  assert.deepEqual(await ids({ site: 'films.test' }), ['failed-films', 'new-films', 'old-films']);
  assert.deepEqual(await ids({ site: 'films.test', status: 'done' }), ['new-films', 'old-films']);
  assert.deepEqual(await ids({ since: T0 + 1500 }), ['failed-films', 'new-films']);
  assert.deepEqual(await ids({ site: 'films.test', limit: 1 }), ['failed-films']);
});

test('agentsOf: each agent of a run gets its own steps, tokens and time, nested agents apart', () => {
  const lead = runSpans({ task: 't', steps: 0, agent: 'Lead' });
  const worker = runSpans({ task: 't', steps: 4, tokensPerStep: 250, msPerStep: 2000, site: 'films.test', job: 'seats', agent: 'Worker' });
  worker[0]!.parentSpanId = lead[0]!.spanId;
  const wait = span({ kind: 'wait', traceId: 't', agent: 'Worker', parentSpanId: worker[0]!.spanId, durationMs: 3000 });
  const agents = agentsOf({ summary: summarize({ traceId: 't', spans: [...lead, ...worker, wait], task: null, now: T0 }), spans: [...lead, ...worker, wait] });

  const byName = new Map(agents.map((a) => [a.task.agent, a]));
  assert.deepEqual([...byName.keys()].sort(), ['Lead', 'Worker']);
  const w = byName.get('Worker')!;
  assert.equal(w.steps.length, 4);
  assert.equal(w.site, 'films.test');
  assert.equal(w.job, 'seats');
  assert.equal(w.tokens, 1000);
  assert.equal(w.ms, 8000 - 3000, 'time waiting on the person is not the agent\'s');
  assert.equal(byName.get('Lead')!.steps.length, 0);
  assert.equal(byName.get('Lead')!.job, 'any');
});
