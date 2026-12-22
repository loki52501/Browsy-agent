import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { FixId, TaskId } from '../src/contracts.ts';
import { findChrome, localChrome } from '../src/browser/local.ts';
import type { SpanRecord } from '../src/monitor/model.ts';
import { createMemoryTelemetry } from '../src/monitor/store/memory.ts';
import type { TelemetryStore } from '../src/monitor/store/TelemetryStore.ts';
import { safetyCheck } from '../src/recipes/check.ts';
import { openRecipeLibrary } from '../src/recipes/library.ts';
import { admit } from '../src/recipes/test.ts';
import { createToolSmith } from '../src/watch/toolSmith.ts';
import { catscanTraces } from '../src/watch/traces.ts';
import { startRecipeSite } from './recipeSite.ts';
import { startSite } from './site.ts';
import { span, T0 } from './watchSpans.ts';

const skip = findChrome() ? false : 'Chrome not found: install Google Chrome or set BROWSY_CHROME to run the browser tests';

let site: Awaited<ReturnType<typeof startSite>>;
let fly: Awaited<ReturnType<typeof startRecipeSite>>;
let tempDir = '';
before(async () => {
  site = await startSite();
  fly = await startRecipeSite();
  tempDir = mkdtempSync(join(tmpdir(), 'browsy-smith-'));
});
after(async () => {
  await site.close();
  await fly.close();
  rmSync(tempDir, { recursive: true, force: true });
});

/** A step as the agent called it: browser tool names including reads such as find and read_page. */
type Recorded = { action: { tool: string; [arg: string]: unknown }; label?: string; effect?: string; status?: SpanRecord['status'] };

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

test('a working run becomes a draft recipe: its steps as data, what it typed as an input, a wait after each change, switched off', async () => {
  const store = createMemoryTelemetry();
  const traces = catscanTraces(store);
  const task = await recordRun(store, 'task-search', searchRun());
  const draft = await createToolSmith({ traces }).fromWorkingRun(await traces.getTrace(task), { success: 'You searched for: red shoes', fix: 'fix-1' as FixId });

  assert.equal(draft.name, 'site_127_0_0_1_search');
  assert.deepEqual(draft.scope, { kind: 'site', host: '127.0.0.1' });
  assert.deepEqual(draft.inputs, [{ name: 'search', description: 'Text for the textbox "Search".', required: true }]);
  assert.deepEqual(draft.steps, [
    { kind: 'go_to', url: { text: `${site.url}/` } },
    { kind: 'wait_for', target: { role: 'textbox', name: { text: 'Search' } } },
    { kind: 'type', target: { role: 'textbox', name: { text: 'Search' } }, value: { input: 'search' }, submit: true },
    { kind: 'wait_for' },
  ]);
  assert.deepEqual(draft.test, { startUrl: `${site.url}/`, inputs: { search: 'red shoes' }, success: 'You searched for: red shoes' });
  assert.deepEqual([draft.status, draft.on], ['draft', false]);
  assert.deepEqual(draft.from, { trace: 'task-search', fix: 'fix-1' });
  assert.deepEqual(safetyCheck(draft), { ok: true });
  assert.doesNotMatch(JSON.stringify(draft.steps), /oops|e9|e2/, "the failed step and the run's element refs are not in the recipe");
});

/** The Cleartrip case: Search pressed before the origin was set, then the origin picked from the list. */
const flightRun = (): Recorded[] => [
  { action: { tool: 'navigate', url: `${fly.url}/` }, label: `navigate ${fly.url}/`, effect: 'navigated' },
  { action: { tool: 'click', ref: 'e3' }, label: 'click e3 (button "Search"): ok.', effect: 'changed' },
  { action: { tool: 'click', ref: 'e6' }, label: 'click e6 (button "Nothing"): ok.', effect: 'none' },
  { action: { tool: 'type', ref: 'e1', text: 'New Delhi' }, label: 'type e1 (textbox "From"): ok.' },
  { action: { tool: 'click', ref: 'e9' }, label: 'click e9 (option "New Delhi, IN - Indira Gandhi Airport (DEL)"): ok.' },
  { action: { tool: 'click', ref: 'e3' }, label: 'click e3 (button "Search"): ok.', effect: 'navigated' },
];

test('a click on the option the typing opened becomes choose, and the recipe passes its test', { skip }, async () => {
  const store = createMemoryTelemetry();
  const traces = catscanTraces(store);
  const trace = await traces.getTrace(await recordRun(store, 'task-fly', flightRun()));
  const draft = await createToolSmith({ traces }).fromWorkingRun(trace, { success: 'Flights from DEL', name: 'set_origin' });
  assert.deepEqual(
    draft.steps.map((step) => step.kind),
    ['go_to', 'wait_for', 'type', 'choose', 'wait_for', 'click', 'wait_for'],
    'the Search pressed before the origin was set is left out',
  );
  assert.deepEqual(draft.steps[3], { kind: 'choose', target: { role: 'textbox', name: { text: 'From' } }, value: { input: 'from' } });
  assert.deepEqual(draft.steps.at(-1), { kind: 'wait_for', text: { text: 'Flights from DEL' } });
  const admission = await admit(draft, { library: openRecipeLibrary(), browser: localChrome({ tempDir }), replay: { waitMs: 3000 } });
  assert.deepEqual(admission.runs.map((r) => r.detail), ['passed', 'passed', 'passed']);
});

/** The real Cleartrip steps of trace imax-2026-12-22T00-59-18-892Z, as the owner listed them: the page keeps changing, so the reads record as changed. */
const cleartripRun = (): Recorded[] => [
  { action: { tool: 'navigate', url: 'https://www.cleartrip.com/flights' }, label: 'navigate https://www.cleartrip.com/flights', effect: 'navigated' },
  { action: { tool: 'click', ref: 'e1' }, label: 'click e1 (button "close (icon)"): ok.' },
  { action: { tool: 'click', ref: 'e2' }, label: 'click e2 (textbox "Where from?"): ok.' },
  { action: { tool: 'click', ref: 'e3' }, label: 'click e3 (textbox "Where to?"): ok.' },
  { action: { tool: 'type', ref: 'e3', text: 'New Delhi' }, label: 'type e3 (textbox "Where to?"): ok.' },
  { action: { tool: 'find', query: 'New Delhi' }, label: 'find "New Delhi": 10 matches' },
  { action: { tool: 'click', ref: 'e9' }, label: 'click e9 (p "New Delhi, IN - Indira Gandhi Airport (DEL)"): ok.' },
  { action: { tool: 'click', ref: 'e4' }, label: 'click e4 (button "Wed, Dec 23"): ok.' },
  { action: { tool: 'click', ref: 'e5' }, label: 'click e5 (gridcell "Thu Jan 14 2027"): ok.' },
  { action: { tool: 'click', ref: 'e6' }, label: 'click e6 (button "Search Flights"): ok.' },
  { action: { tool: 'read_page' }, label: 'read_page: ok.' },
  { action: { tool: 'click', ref: 'e2' }, label: 'click e2 (textbox "Where from?"): ok.' },
  { action: { tool: 'find', query: 'Bengaluru Kempegowda' }, label: 'find "Bengaluru Kempegowda": 2 matches' },
  { action: { tool: 'click', ref: 'e7' }, label: 'click e7 (p "Bengaluru, IN - Kempegowda International Airport"): ok.' },
  { action: { tool: 'click', ref: 'e6' }, label: 'click e6 (button "Search Flights"): ok.', effect: 'navigated' },
];

test('the real Cleartrip run: the reads are left out though the page changed under them, and the early Search is dropped', async () => {
  const store = createMemoryTelemetry();
  const traces = catscanTraces(store);
  const trace = await traces.getTrace(await recordRun(store, 'task-cleartrip', cleartripRun()));
  const draft = await createToolSmith({ traces }).fromWorkingRun(trace, { success: 'Bengaluru', name: 'cleartrip_search' });
  const acting = draft.steps.filter((step) => step.kind !== 'wait_for').map((step) => `${step.kind} ${'target' in step && step.target && 'text' in step.target.name ? step.target.name.text : ''}`.trim());
  assert.deepEqual(acting, [
    'go_to',
    'click close (icon)',
    'click Where from?',
    'click Where to?',
    'type Where to?',
    'choose Where to?',
    'click Wed, Dec 23',
    'click Thu Jan 14 2027',
    'click Where from?',
    'click Bengaluru, IN - Kempegowda International Airport',
    'click Search Flights',
  ]);
});

test('a page saved and a script that worked become save_file and run_script steps, the whole script kept', async () => {
  const store = createMemoryTelemetry();
  const traces = catscanTraces(store);
  const script = `import json\n${'# a long script\n'.repeat(20)}print(json.dumps([1]))`;
  const trace = await traces.getTrace(
    await recordRun(store, 'task-rows', [
      { action: { tool: 'navigate', url: `${site.url}/` }, label: `navigate ${site.url}/`, effect: 'navigated' },
      { action: { tool: 'save_page', name: 'Results' }, label: 'save_page: saved as pages/results.html (5 KB).', effect: 'scrolled' },
      { action: { tool: 'run_script', language: 'python', script }, label: 'run_script: exit 0 in 0.4 s.' },
    ]),
  );
  const draft = await createToolSmith({ traces }).fromWorkingRun(trace, { success: 'x', name: 'rows' });
  assert.deepEqual(draft.steps.filter((s) => s.kind === 'save_file' || s.kind === 'run_script'), [{ kind: 'save_file', path: 'pages/results.html' }, { kind: 'run_script', script }]);
});

test('a recipe is only learned from a run that worked and whose steps can be repeated', async () => {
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

test('from a working run to a tested recipe in the library: admitted on three passes, kept off when the test fails', { skip }, async () => {
  const store = createMemoryTelemetry();
  const traces = catscanTraces(store);
  const smith = createToolSmith({ traces });
  const library = openRecipeLibrary();
  const browser = localChrome({ tempDir });
  const trace = await traces.getTrace(await recordRun(store, 'task-search', searchRun()));

  const good = await admit(await smith.fromWorkingRun(trace, { success: 'You searched for: red shoes' }), { library, browser, replay: { waitMs: 3000 } });
  assert.equal(good.verdict, 'pass');
  assert.deepEqual(good.runs.map((r) => r.passed), [true, true, true]);
  assert.deepEqual([good.recipe.id, good.recipe.status, good.recipe.on], ['site_127_0_0_1_search@1', 'trial', true]);
  assert.deepEqual(library.recipesFor('127.0.0.1').map((r) => [r.id, r.status]), [['site_127_0_0_1_search@1', 'trial']]);

  const bad = await admit(await smith.fromWorkingRun(trace, { success: 'Your order is confirmed' }), { library, browser, replay: { waitMs: 500 } });
  assert.equal(bad.verdict, 'fail');
  assert.deepEqual([bad.recipe.id, library.get(bad.recipe.id)!.status, library.get(bad.recipe.id)!.on], ['site_127_0_0_1_search@2', 'draft', false]);
  assert.deepEqual(library.recipesFor('127.0.0.1').map((r) => r.id), ['site_127_0_0_1_search@1'], 'agents keep the version that passed');
});
