import assert from 'node:assert/strict';
import { test } from 'node:test';
import { linksOf } from '../src/monitor/links.ts';
import type { SpanRecord } from '../src/monitor/model.ts';

let n = 0;
const span = (over: Partial<SpanRecord>): SpanRecord => ({
  spanId: `s${++n}`, traceId: 't', parentSpanId: 'root', kind: 'tool', layer: 'tools', name: 'x', agent: '/root/w', phase: 'answer', status: 'ok', error: null,
  startedAt: 0, durationMs: 10, selfMs: 10, model: null, providerId: null, tokens: null, costUsd: null, site: null, attrs: {}, hasPayload: false, ...over,
});

test('what went where: a model call to its tool calls, a result to the call that read it, a saved page to its script, a worker answer to its parent, the answer to the chat', () => {
  const root = span({ spanId: 'root', parentSpanId: null, kind: 'task', agent: '/root', attrs: { path: '/root' }, startedAt: 0, durationMs: 1000 });
  const inbound = span({ kind: 'channel.in', agent: 'system', startedAt: -5, durationMs: 1 });
  const team = span({ kind: 'tool', name: 'team', agent: '/root', startedAt: 10, durationMs: 800 });
  const worker = span({ kind: 'task', agent: '/root/w', attrs: { path: '/root/w' }, startedAt: 20, durationMs: 700 });
  const ask = span({ kind: 'llm', agent: '/root/w', startedAt: 30, durationMs: 10, attrs: { toolCalls: ['c1', 'c2'] } });
  const save = span({ kind: 'tool', name: 'save_page', agent: '/root/w', startedAt: 50, durationMs: 10, attrs: { callId: 'c1' } });
  const saved = span({ kind: 'engine', name: 'computer save', parentSpanId: save.spanId, startedAt: 52, durationMs: 5, attrs: { path: 'pages/results.html' } });
  const script = span({ kind: 'tool', name: 'run_script', agent: '/root/w', startedAt: 70, durationMs: 10, attrs: { callId: 'c2' } });
  const ran = span({ kind: 'engine', name: 'computer run', parentSpanId: script.spanId, startedAt: 72, durationMs: 5, attrs: { files: ['pages/results.html'] } });
  const read = span({ kind: 'llm', agent: '/root/w', startedAt: 90, durationMs: 10 });
  const sent = span({ kind: 'channel.out', agent: 'system', startedAt: 1001, durationMs: 1 });
  const links = linksOf([root, inbound, team, worker, ask, save, saved, script, ran, read, sent]).map((l) => `${l.from} ${l.what} ${l.to}`);
  for (const want of [
    `${ask.spanId} asked for ${save.spanId}`,
    `${ask.spanId} asked for ${script.spanId}`,
    `${save.spanId} result read by ${read.spanId}`,
    `${saved.spanId} saved page read by ${ran.spanId}`,
    `${worker.spanId} answer to ${team.spanId}`,
    `root answer sent ${sent.spanId}`,
    `${inbound.spanId} request root`,
  ])
    assert.ok(links.includes(want), `missing: ${want}\nhave:\n${links.join('\n')}`);
});
