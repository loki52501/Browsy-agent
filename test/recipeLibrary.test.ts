import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { BrowserProvider, RecipeId, SessionId, Step } from '../src/contracts.ts';
import { findChrome, localChrome } from '../src/browser/local.ts';
import { openRecipeLibrary } from '../src/recipes/library.ts';
import type { RecipeDraft } from '../src/recipes/parse.ts';
import { admit, createRecipeTest } from '../src/recipes/test.ts';
import { useRecipeTool } from '../src/recipes/tool.ts';
import { startRecipeSite } from './recipeSite.ts';

const skip = findChrome() ? false : 'Chrome not found: install Google Chrome or set BROWSY_CHROME to run the browser tests';

let site: Awaited<ReturnType<typeof startRecipeSite>>;
let tempDir = '';
before(async () => {
  site = await startRecipeSite();
  tempDir = mkdtempSync(join(tmpdir(), 'browsy-recipelib-'));
});
after(async () => {
  await site.close();
  rmSync(tempDir, { recursive: true, force: true });
});

const t = (text: string) => ({ text });
const steps = (): Step[] => [
  { kind: 'go_to', url: t(`${site.url}/`) },
  { kind: 'type', target: { role: 'textbox', name: t('From') }, value: { input: 'city' } },
  { kind: 'choose', target: { role: 'textbox', name: t('From') }, value: { input: 'city' } },
  { kind: 'click', target: { role: 'button', name: t('Search') } },
  { kind: 'wait_for', text: t('Flights from') },
];

const draft = (over: Partial<RecipeDraft> = {}): RecipeDraft => ({
  name: 'set_origin',
  scope: { kind: 'site', host: 'shop.test' },
  problem: 'Search was pressed before the origin was set.',
  description: 'Sets the origin and searches.',
  inputs: [{ name: 'city', description: 'Where from', required: true }],
  steps: [{ kind: 'click', target: { role: 'button', name: t('Search') } }],
  test: { startUrl: 'https://shop.test/', inputs: { city: 'Goa' }, success: 'Flights from' },
  status: 'draft',
  on: false,
  from: {},
  ...over,
});

test('a change is a new version; the library gives the newest that is on and not retired', async () => {
  const library = openRecipeLibrary();
  const one = await library.publish({ ...draft(), status: 'trial', on: true });
  const two = await library.publish({ ...draft({ description: 'Better.' }), status: 'trial', on: true });
  assert.deepEqual([one.id, two.id], ['set_origin@1', 'set_origin@2']);
  assert.equal(library.get(one.id)?.description, 'Sets the origin and searches.');
  assert.deepEqual(library.recipesFor('www.shop.test').map((r) => r.id), ['set_origin@2']);
  await library.setOn({ id: two.id }, false);
  assert.deepEqual(library.recipesFor('shop.test').map((r) => r.id), ['set_origin@1']);
  await library.retire('set_origin');
  assert.deepEqual(library.recipesFor('shop.test'), []);
  await assert.rejects(library.setStatus(one.id, 'trial'), /stays retired/);
  assert.deepEqual(library.recipesFor('other.test'), []);
});

test('a recipe is for one site only: scope everywhere and kind are refused', async () => {
  const library = openRecipeLibrary();
  await assert.rejects(library.publish(draft({ scope: { kind: 'everywhere' } })), /one site only for now/);
  await assert.rejects(library.publish(draft({ scope: { kind: 'kind', siteKind: 'flights' } })), /one site only for now/);
  await assert.rejects(library.publish(draft({ steps: [{ kind: 'click', code: 'x' } as unknown as Step] })), /not valid/);
});

test('the library on a file comes back as it was, and a line that is not a recipe is skipped', async () => {
  const file = join(tempDir, 'recipes.jsonl');
  const library = openRecipeLibrary({ file });
  const one = await library.publish({ ...draft(), status: 'trial', on: true });
  await library.record(one.id, true);
  await library.record(one.id, false);
  await library.addNote({ site: 'shop.test', text: 'Pick from the list.', at: 1 });
  appendFileSync(file, JSON.stringify({ t: 'recipe', recipe: { id: 'evil@1', name: 'evil', code: 'process.exit()' } }) + '\n');
  const bad: string[] = [];
  const again = openRecipeLibrary({ file, onBadLine: (line) => bad.push(line) });
  assert.deepEqual(again.get(one.id)?.score, { uses: 2, passed: 1 });
  assert.equal(again.get(one.id)?.status, 'trial');
  assert.deepEqual(again.notes().map((n) => n.text), ['Pick from the list.']);
  assert.equal(again.get('evil@1' as RecipeId), undefined);
  assert.match(bad[0] ?? '', /^evil@1: /);
});

/** Local Chrome, counting the browsers; `breakRun` makes typing fail in that browser. */
function countingChrome(breakRun?: number): { provider: BrowserProvider; opened: () => number; closed: () => number } {
  const chrome = localChrome({ tempDir });
  let opened = 0;
  let closed = 0;
  return {
    opened: () => opened,
    closed: () => closed,
    provider: {
      name: 'counting-chrome',
      async open(signal, opts) {
        const n = ++opened;
        const session = await chrome.open(signal, opts);
        return {
          observe: () => session.observe(),
          act: async (action) => (n === breakRun && action.tool === 'type' ? { ok: false, errorClass: 'stale_ref', message: 'The element is gone.' } : session.act(action)),
          close: async () => {
            closed++;
            await session.close();
          },
        };
      },
    },
  };
}

const local = (): RecipeDraft => draft({ scope: { kind: 'site', host: '127.0.0.1' }, steps: steps(), test: { startUrl: `${site.url}/`, inputs: { city: 'New Delhi' }, success: 'Flights from DEL' } });

test('admit: three passes in three fresh browsers put the recipe on trial', { skip }, async () => {
  const chrome = countingChrome();
  const library = openRecipeLibrary();
  const admission = await admit(local(), { library, browser: chrome.provider, replay: { waitMs: 2000 } });
  assert.deepEqual(admission.runs.map((r) => r.detail), ['passed', 'passed', 'passed']);
  assert.equal(admission.verdict, 'pass');
  assert.deepEqual([chrome.opened(), chrome.closed()], [3, 3]);
  assert.deepEqual(library.recipesFor('127.0.0.1').map((r) => [r.id, r.status, r.on]), [['set_origin@1', 'trial', true]]);
});

test('admit: two passes of three leave the draft off', { skip }, async () => {
  const chrome = countingChrome(2);
  const library = openRecipeLibrary();
  const admission = await admit(local(), { library, browser: chrome.provider, replay: { waitMs: 2000 } });
  assert.deepEqual(admission.runs.map((r) => r.passed), [true, false, true]);
  assert.match(admission.runs[1]!.detail, /Step 2 of 5 .* does not fit: .*The element is gone/);
  assert.equal(admission.verdict, 'fail');
  assert.equal(chrome.closed(), 3);
  assert.deepEqual(library.recipesFor('127.0.0.1'), []);
  assert.equal(library.versions()[0]?.status, 'draft');
});

test('a recipe that fails the safety check is never replayed: no browser is opened', async () => {
  let opened = 0;
  const provider: BrowserProvider = { name: 'never', open: () => (opened++, Promise.reject(new Error('must not open'))) };
  const library = openRecipeLibrary();
  const published = await library.publish(draft({ steps: [{ kind: 'click', target: { role: 'button', name: t('Pay now') } }] }));
  const recipeTest = createRecipeTest({ recipe: published, browser: provider });
  const runs = await recipeTest.run();
  assert.equal(opened, 0);
  assert.match(runs[0]!.detail, /\(paying\)/);
  assert.equal(recipeTest.verdict(runs), 'fail');
  const run = (n: number, passed: boolean) => ({ n, passed, detail: '', ms: 1 });
  assert.equal(recipeTest.verdict([run(1, true), run(2, true), run(3, true)]), 'pass');
  assert.equal(recipeTest.verdict([run(1, true), run(2, true)]), 'fail');
});

test('use_recipe lists the recipes, checks its inputs, replays, and scores each use', { skip }, async () => {
  const library = openRecipeLibrary();
  const published = await library.publish({ ...local(), status: 'trial', on: true });
  const tool = useRecipeTool(library.recipesFor('127.0.0.1'), { record: (id, passed) => library.record(id, passed) })!;
  assert.match(tool.description, /- set_origin\(city\): Sets the origin and searches\. Saves: Search was pressed/);
  assert.equal(useRecipeTool([], { record: async () => undefined }), undefined);
  const ctx = { level: 'worker' as const };
  assert.match((tool.check({ name: 'nope' }, ctx) as { message: string }).message, /name must be one of: set_origin/);
  assert.match((tool.check({ name: 'set_origin', inputs: {} }, ctx) as { message: string }).message, /needs city/);
  assert.match((tool.check({ name: 'set_origin', inputs: { city: 'x', y: 'z' } }, ctx) as { message: string }).message, /no input y/);
  const browser = await localChrome({ tempDir }).open();
  try {
    const run = (city: string) => tool.run({ name: 'set_origin', inputs: { city } }, { session: 's' as SessionId, path: '/w', level: 'worker', signal: new AbortController().signal, browser });
    assert.equal((await run('Bengaluru')).kind, 'error', 'the success text is the test city swapped: Flights from DEL is not shown for BLR');
    assert.equal((await run('New Delhi')).kind, 'ok');
  } finally {
    await browser.close();
  }
  assert.deepEqual(library.get(published.id)?.score, { uses: 2, passed: 1 });
});
