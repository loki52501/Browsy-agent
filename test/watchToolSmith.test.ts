import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { Action, FixId, TaskId } from '../src/contracts.ts';
import { findChrome, localChrome } from '../src/browser/local.ts';
import type { SpanRecord } from '../src/monitor/model.ts';
import { createMemoryTelemetry } from '../src/monitor/store/memory.ts';
import type { TelemetryStore } from '../src/monitor/store/TelemetryStore.ts';
import { openToolLibrary } from '../src/watch/library.ts';
import { admit, createToolSmith } from '../src/watch/toolSmith.ts';
import { safetyCheck } from '../src/watch/toolTest.ts';
import { catscanTraces } from '../src/watch/traces.ts';
import { startSite } from './site.ts';
import { span, T0 } from './watchSpans.ts';

const skip = findChrome() ? false : 'Chrome not found: install Google Chrome or set BROWSY_CHROME to run the browser tests';

let site: Awaited<ReturnType<typeof startSite>>;
let tempDir = '';
before(async () => {
  site = await startSite();
  tempDir = mkdtempSync(join(tmpdir(), 'browsy-smith-'));
});
after(async () => {
  await site.close();
  rmSync(tempDir, { recursive: true, force: true });
});

type Recorded = { action: Action; label?: string; effect?: string; status?: SpanRecord['status'] };

/** Writes one agent's run as the agent loop records it: a tool span per step, the action as its payload input. */
async function recordRun(store: TelemetryStore, task: string, steps: Recorded[], status: SpanRecord['status'] = 'ok'): Promise<TaskId> {
  const root = span({ kind: 'task', traceId: task, name: 'Find red shoes', agent: 'Find red shoes', status, attrs: { job: 'search' } });
  const tools = steps.map((s, i) =>
    span({
      kind: 'tool', traceId: task, agent: 'Find red shoes', parentSpanId: root.spanId, name: s.action.tool, site: '127.0.0.1', startedAt: T0 + i, hasPayload: true,
      status: s.status ?? 'ok', attrs: { step: i + 1, ok: (s.status ?? 'ok') === 'ok', effect: s.effect ?? 'changed', ...(s.label ? { label: s.label } : {}) },
    }),
  );
  await store.write({
    spans: [root, ...tools],
    payloads: tools.map((t, i) => ({ spanId: t.spanId, traceId: task, input: steps[i]!.action, output: { ok: true }, inputBytes: 1, outputBytes: 1 })),
    metrics: [],
  });
  return task as TaskId;
}

/** The run that worked: open the shop, look, mistype once on a stale element, then search. */
const searchRun = (): Recorded[] => [
  { action: { tool: 'navigate', url: `${site.url}/` }, label: `navigate ${site.url}/`, effect: 'navigated' },
  { action: { tool: 'snapshot' }, effect: 'read' },
  { action: { tool: 'type', ref: 'e9', text: 'oops' }, label: 'e9', status: 'error' },
  { action: { tool: 'type', ref: 'e2', text: 'red shoes', submit: true }, label: 'type e2 (textbox "Search"): ok.', effect: 'navigated' },
];

test('a working run becomes a draft tool: its steps as code, what it typed as an input, switched off', async () => {
  const store = createMemoryTelemetry();
  const traces = catscanTraces(store);
  const task = await recordRun(store, 'task-search', searchRun());
  const draft = await createToolSmith({ traces }).fromWorkingRun(await traces.getTrace(task), { success: 'You searched for: red shoes', fix: 'fix-1' as FixId });

  assert.equal(draft.name, 'site_127_0_0_1_search');
  assert.deepEqual(draft.scope, { kind: 'site', host: '127.0.0.1' });
  assert.deepEqual(draft.inputs, { type: 'object', properties: { search: { type: 'string', description: 'Text for the textbox "Search".' } }, required: ['search'] });
  assert.deepEqual(draft.test, { startUrl: `${site.url}/`, inputs: { search: 'red shoes' }, success: 'You searched for: red shoes' });
  assert.deepEqual([draft.status, draft.on], ['draft', false]);
  assert.deepEqual(draft.from, { trace: 'task-search', fix: 'fix-1' });
  assert.deepEqual(safetyCheck(draft.code, ['127.0.0.1']), { ok: true });
  assert.doesNotMatch(draft.code, /oops|e9|e2/, 'the failed step and the run\'s element refs are not in the tool');
});

test('a tool is only learned from a run that worked and whose steps can be repeated', async () => {
  const store = createMemoryTelemetry();
  const traces = catscanTraces(store);
  const smith = createToolSmith({ traces });
  const opts = { success: 'x' };

  const failed = await recordRun(store, 'task-failed', searchRun(), 'error');
  await assert.rejects(async () => smith.fromWorkingRun(await traces.getTrace(failed), opts), /only learned from a run that worked/);

  const blind = await recordRun(store, 'task-blind', [{ action: { tool: 'click', ref: 'e4' }, label: 'e4' }]);
  await assert.rejects(async () => smith.fromWorkingRun(await traces.getTrace(blind), opts), /does not say which element/);

  const looked = await recordRun(store, 'task-looked', [{ action: { tool: 'snapshot' }, effect: 'read' }]);
  await assert.rejects(async () => smith.fromWorkingRun(await traces.getTrace(looked), opts), /no step that can be repeated/);

  await assert.rejects(smith.fromWorkingRun(null, opts), /not a trace/);
});

test('from a working run to a tested tool in the library: admitted on three passes, kept off when the test fails', { skip }, async () => {
  const store = createMemoryTelemetry();
  const traces = catscanTraces(store);
  const smith = createToolSmith({ traces });
  const library = openToolLibrary();
  const browser = localChrome({ tempDir });
  const trace = await traces.getTrace(await recordRun(store, 'task-search', searchRun()));

  const good = await admit(await smith.fromWorkingRun(trace, { success: 'You searched for: red shoes' }), { library, browser });
  assert.equal(good.verdict, 'pass');
  assert.deepEqual(good.runs.map((r) => r.passed), [true, true, true]);
  assert.deepEqual([good.version.id, good.version.status, good.version.on], ['site_127_0_0_1_search@1', 'trial', true]);
  assert.deepEqual((await library.forSite('127.0.0.1')).tools.map((t) => [t.id, t.status]), [['site_127_0_0_1_search@1', 'trial']]);

  const bad = await admit(await smith.fromWorkingRun(trace, { success: 'Your order is confirmed' }), { library, browser });
  assert.equal(bad.verdict, 'fail');
  assert.deepEqual([bad.version.id, library.get(bad.version.id)!.status, library.get(bad.version.id)!.on], ['site_127_0_0_1_search@2', 'draft', false]);
  assert.deepEqual((await library.forSite('127.0.0.1')).tools.map((t) => t.id), ['site_127_0_0_1_search@1'], 'agents keep the version that passed');
});
