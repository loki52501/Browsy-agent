// CATScan on the new classes: with a Telemetry, each session records its task, turn and tool spans, and
// the task spans form the tree orchestrator > subordinate > worker.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { BrowsyAgent } from '../src/agent/agent.ts';
import type { ToolResult } from '../src/contracts.ts';
import { createMonitor, type Monitor } from '../src/monitor/index.ts';
import type { SpanRecord } from '../src/monitor/model.ts';
import { createMemoryTelemetry } from '../src/monitor/store/memory.ts';
import { summarize } from '../src/monitor/summary.ts';
import { call, calls, fakeBrowser, say, scripted, spec, tool } from './agentKit.ts';

const dirs: string[] = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

async function monitorOn(): Promise<Monitor & { store: NonNullable<Monitor['store']> }> {
  const dir = mkdtempSync(join(tmpdir(), 'browsy-agent-trace-'));
  dirs.push(dir);
  const monitor = await createMonitor({ env: {}, dataDir: dir, codeVersion: 'test', store: createMemoryTelemetry(), settings: () => ({}) });
  assert.ok(monitor.store);
  return monitor as Monitor & { store: NonNullable<Monitor['store']> };
}

const team = (action: string, args: Record<string, unknown> = {}) => call('team', { action, ...args });
const task = (spans: SpanRecord[], name: string): SpanRecord => {
  const found = spans.find((s) => s.kind === 'task' && s.name === name);
  assert.ok(found, `no task span "${name}" in ${spans.map((s) => `${s.kind}:${s.name}`).join(', ')}`);
  return found;
};
const under = (spans: SpanRecord[], parent: SpanRecord, kind: SpanRecord['kind']): SpanRecord[] => spans.filter((s) => s.parentSpanId === parent.spanId && s.kind === kind).sort((a, b) => a.startedAt - b.startedAt);

test('a three-level run is one trace: each agent a task span under the agent that started it, with its own turns and tools', async () => {
  const monitor = await monitorOn();
  const { telemetry } = monitor;
  const browser = fakeBrowser();
  const click = tool('click', undefined, { family: 'browser' });
  const worker = new BrowsyAgent(spec({ name: 'worker', tools: [click], model: scripted([() => call('click', { ref: 'e1' }), () => say('Row K is free.')]) }), { telemetry });
  const subordinate = new BrowsyAgent(
    spec({ name: 'subordinate', level: 'subordinate', team: { on: true, atOnce: 2 }, model: scripted([() => team('start', { agent: 'worker', name: 'seats-3pm', task: 'Check 3pm' }), () => team('wait'), () => say('3pm has row K.')]) }),
    { telemetry, members: [worker] },
  );
  const orchestrator = new BrowsyAgent(
    spec({ name: 'orchestrator', level: 'orchestrator', team: { on: true, atOnce: 2 }, model: scripted([() => team('start', { agent: 'subordinate', name: 'dune', task: 'Find Dune seats' }), () => team('wait'), () => say('Dune at 3pm, row K.')]) }),
    { telemetry, members: [subordinate] },
  );

  const root = orchestrator.start('Book Dune', { browser: browser.provider });
  assert.deepEqual(await root.result(), { kind: 'done', answer: 'Dune at 3pm, row K.' });
  await monitor.flush();

  const spans = await monitor.store.listSpans(root.id);
  const [top, middle, leaf] = [task(spans, 'root'), task(spans, 'dune'), task(spans, 'seats-3pm')];
  assert.deepEqual([top.parentSpanId, top.agent, top.attrs.role, top.attrs.level, top.attrs.taskId], [null, '/root', 'orchestrator', 1, root.id]);
  assert.deepEqual([middle.parentSpanId, middle.agent, middle.attrs.role, middle.attrs.level], [top.spanId, '/root/dune', 'subordinate', 2]);
  assert.deepEqual([leaf.parentSpanId, leaf.agent, leaf.attrs.role, leaf.attrs.level], [middle.spanId, '/root/dune/seats-3pm', 'worker', 3]);
  assert.ok(spans.every((s) => s.traceId === root.id), 'every span is in the one trace');
  assert.deepEqual([top.status, top.attrs.outcome, top.attrs.model], ['ok', 'done', 'scripted']);

  assert.deepEqual(under(spans, top, 'turn').map((t) => t.name), ['turn 1', 'turn 2', 'turn 3']);
  assert.deepEqual(under(spans, leaf, 'turn').map((t) => t.name), ['turn 1', 'turn 2']);
  const [started] = under(spans, under(spans, top, 'turn')[0]!, 'tool');
  assert.deepEqual([started?.name, started?.agent, started?.status, started?.attrs.ok], ['team', '/root', 'ok', true]);
  const [clicked] = under(spans, under(spans, leaf, 'turn')[0]!, 'tool');
  assert.deepEqual([clicked?.name, clicked?.agent, clicked?.site, clicked?.attrs.effect, clicked?.attrs.step], ['click', '/root/dune/seats-3pm', 'shop.test', 'none', 1]);
  // What the watch monitor reads off a step: what it did, whose session it was, and the kind of job.
  assert.deepEqual([clicked?.attrs.ok, clicked?.attrs.label, clicked?.attrs.session, clicked?.attrs.job, leaf.attrs.job], [true, 'ok', leaf.attrs.taskId, 'worker', 'worker']);

  const summary = summarize({ traceId: root.id, spans, task: null, now: Date.now() });
  assert.deepEqual([summary.agents, summary.turns, summary.toolCalls, summary.status], [3, 8, 5, 'done']);
});

test('refused and unknown calls, a stop for the person and a cancel all show in the spans', async () => {
  const monitor = await monitorOn();
  const pay = tool('pay', (): ToolResult => ({ kind: 'needs_you', reason: 'paying', question: 'Pay $12?', actionId: 'pay-1' }));
  const picky = tool('picky', undefined, { check: () => ({ ok: false, message: 'not like that' }) });
  const fail = tool('fail', (): ToolResult => ({ kind: 'error', errorClass: 'stale_ref', message: 'e9 is gone' }));
  const model = scripted([() => calls(['fly', {}], ['picky', {}], ['fail', {}], ['pay', {}])]);
  const session = new BrowsyAgent(spec({ model, tools: [pay, picky, fail] }), { telemetry: monitor.telemetry }).start('go', { slug: 'buyer' });

  assert.equal((await session.result()).kind, 'needs_you');
  session.cancel();
  assert.deepEqual(await session.result(), { kind: 'stopped', by: 'you' });
  await monitor.flush();

  const spans = await monitor.store.listSpans(session.id);
  const tools = spans.filter((s) => s.kind === 'tool');
  const row = (name: string) => {
    const s = tools.find((t) => t.name === name);
    return [s?.status, s?.error];
  };
  assert.deepEqual(row('fly'), ['error', 'There is no tool named "fly".']);
  assert.deepEqual(row('picky'), ['blocked', 'not like that']);
  assert.deepEqual(row('fail'), ['error', 'stale_ref: e9 is gone']);
  const failed = tools.find((t) => t.name === 'fail');
  assert.deepEqual([failed?.attrs.ok, failed?.attrs.errorClass, failed?.attrs.label], [false, 'stale_ref', 'e9 is gone']);
  assert.ok(tools.every((t) => t.attrs.session === session.id && t.attrs.job === 'worker'), 'refused and unknown calls name their session too');
  assert.deepEqual(row('pay'), ['blocked', 'Pay $12?']);
  const wait = spans.find((s) => s.kind === 'wait');
  assert.deepEqual([wait?.name, wait?.layer], ['paying', 'owner']);
  const top = task(spans, 'buyer');
  assert.deepEqual([top.status, top.attrs.outcome, top.attrs.role], ['cancelled', 'stopped', 'worker']);
});
