// Learning a recipe through the whole service with BROWSY_WATCH=on: a task that struggles is flagged,
// the fixer's recipe is made from that run as steps, passes its test and is published, and the next
// task on the same site is offered use_recipe listing it, and uses it. The scenario is explore/learn/scripted.ts.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { learnRun, RECIPE } from '../explore/learn/scripted.ts';
import { findChrome } from '../src/browser/local.ts';
import { USE_RECIPE } from '../src/recipes/tool.ts';
import type { TraceDetailResponse, TracesResponse } from '../src/monitor/api.ts';

const skip = findChrome() ? false : 'Chrome not found: install Google Chrome or set BROWSY_CHROME to run the service end to end';

test('a struggle on a site becomes a recipe that the next task on that site uses', { skip, timeout: 240_000 }, async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'browsy-learn-'));
  const run = await learnRun(dataDir);
  t.after(async () => {
    await run.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  assert.deepEqual(run.answers, ['Search for blue kettle\nThe shop says: You searched for: blue kettle', 'Search for red teapot\nThe shop says: You searched for: red teapot']);
  // The three clicks on a ref that is gone were flagged live; both flags are on the same steps and got one fix.
  assert.deepEqual(run.flags.map((f) => [f.kind, f.site, f.status]).sort(), [['error', '127.0.0.1', 'fixed'], ['loop', '127.0.0.1', 'fixed']]);
  assert.deepEqual(run.fixes.map((f) => [f.kind, f.status]), [['recipe', 'accepted']]);
  const [recipe] = run.recipes;
  assert.equal(run.recipes.length, 1);
  assert.deepEqual([recipe?.id, recipe?.status, recipe?.on, recipe?.score], [`${RECIPE}@1`, 'trial', true, { uses: 1, passed: 1 }]);
  assert.deepEqual(recipe?.scope, { kind: 'site', host: '127.0.0.1' });
  // The three dead clicks are not in it: open the shop, search, wait for the results.
  assert.deepEqual(recipe?.steps.map((s) => s.kind), ['go_to', 'wait_for', 'type', 'wait_for']);

  // Only the worker after the fix was offered use_recipe.
  assert.equal(run.offered.get('blue kettle')?.includes(USE_RECIPE), false);
  assert.equal(run.offered.get('red teapot')?.includes(USE_RECIPE), true);

  // The Trace screen's API shows both tasks and the repair, and task 2's worker used the recipe.
  const api = async <T>(path: string): Promise<T> => (await fetch(`${run.service.panelUrl}/monitor/api${path}`)).json() as Promise<T>;
  const [second, first] = [...run.service.store.state().tasks.values()].sort((a, b) => b.createdAt - a.createdAt);
  assert.ok(first && second);
  // A trace is listed once its summary is written, which happens just after its task ends.
  let traces = await api<TracesResponse>('/traces');
  for (const deadline = Date.now() + 10_000; !traces.items.some((s) => s.traceId === second.id) && Date.now() < deadline; ) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    traces = await api<TracesResponse>('/traces');
  }
  const fix = traces.items.find((s) => s.traceId.startsWith('fix-'));
  assert.ok(fix, traces.items.map((s) => s.traceId).join(', '));
  assert.ok([first.id, second.id].every((id) => traces.items.some((s) => s.traceId === id)));
  const repair = await api<TraceDetailResponse>(`/traces/${fix.traceId}`);
  const tested = repair.spans.find((s) => s.name === 'recipe_test');
  assert.deepEqual([tested?.attrs.verdict, tested?.attrs.version], ['pass', `${RECIPE}@1`]);
  assert.ok(repair.spans.some((s) => s.kind === 'llm'), 'the fixer agent made a model call');
  const used = (await api<TraceDetailResponse>(`/traces/${second.id}`)).spans.filter((s) => s.kind === 'tool' && s.name === USE_RECIPE);
  assert.deepEqual(used.map((s) => [s.status, s.site]), [['ok', '127.0.0.1']]);
});
