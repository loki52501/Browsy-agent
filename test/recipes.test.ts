import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { BrowserSession, Recipe, RecipeId, SessionId, Step, ToolContext } from '../src/contracts.ts';
import { findChrome, localChrome } from '../src/browser/local.ts';
import { safetyCheck } from '../src/recipes/check.ts';
import { parseRecipeDraft } from '../src/recipes/parse.ts';
import { createReplayer, findStrict, successFor } from '../src/recipes/replay.ts';
import { startRecipeSite } from './recipeSite.ts';

const skip = findChrome() ? false : 'Chrome not found: install Google Chrome or set BROWSY_CHROME to run the browser tests';

let site: Awaited<ReturnType<typeof startRecipeSite>>;
let tempDir = '';
before(async () => {
  site = await startRecipeSite();
  tempDir = mkdtempSync(join(tmpdir(), 'browsy-recipes-'));
});
after(async () => {
  await site.close();
  rmSync(tempDir, { recursive: true, force: true });
});

const t = (text: string) => ({ text });
const input = (name: string) => ({ input: name });
const box = (name: string) => ({ role: 'textbox', name: t(name) });
const button = (name: string) => ({ role: 'button', name: t(name) });

/** The way through the flight page: set the origin from its list, then search. */
const PICK_ORIGIN: Step[] = [
  { kind: 'go_to', url: t('') },
  { kind: 'type', target: box('From'), value: input('city') },
  { kind: 'choose', target: box('From'), value: input('city') },
  { kind: 'choose', target: { role: 'combobox', name: t('Class') }, value: input('class') },
  { kind: 'click', target: button('Search') },
  { kind: 'wait_for', text: t('Flights from') },
];

const recipe = (over: Partial<Recipe> = {}): Recipe => ({
  id: 'set_origin@1' as RecipeId,
  name: 'set_origin',
  version: 1,
  scope: { kind: 'site', host: '127.0.0.1' },
  problem: 'Search was pressed before the origin was picked from the list.',
  description: 'Sets the origin from the list and searches.',
  inputs: [
    { name: 'city', description: 'Where from', required: true },
    { name: 'class', description: 'Cabin class', required: true },
  ],
  steps: PICK_ORIGIN.map((step) => (step.kind === 'go_to' ? { kind: 'go_to', url: t(`${site.url}/`) } : step)),
  test: { startUrl: `${site.url}/`, inputs: { city: 'New Delhi', class: 'Economy' }, success: 'Flights from DEL' },
  status: 'trial',
  score: { uses: 0, passed: 0 },
  on: true,
  from: {},
  createdAt: 0,
  ...over,
});

async function withBrowser(fn: (browser: BrowserSession, ctx: ToolContext) => Promise<void>): Promise<void> {
  const browser = await localChrome({ tempDir }).open();
  try {
    await fn(browser, { session: 's1' as SessionId, path: '/w', level: 'worker', signal: new AbortController().signal, browser });
  } finally {
    await browser.close();
  }
}

const replayer = createReplayer({ waitMs: 1500, pollMs: 100 });

test('a recipe sets the origin from the list and searches', { skip }, async () => {
  await withBrowser(async (browser, ctx) => {
    const result = await replayer.replay(recipe(), { city: 'New Delhi', class: 'Business' }, ctx);
    assert.equal(result.kind, 'ok', result.kind === 'error' ? result.message : '');
    const page = await browser.observe();
    assert.match(page.text, /Flights from DEL/);
    assert.match(page.text, /Business fares/);
  });
});

test('choose takes the option the typing made appear, and success follows the inputs', { skip }, async () => {
  await withBrowser(async (_browser, ctx) => {
    const r = recipe({ test: { startUrl: `${site.url}/`, inputs: { city: 'New Delhi', class: 'Economy' }, success: 'Economy fares' } });
    const result = await replayer.replay(r, { city: 'Bengaluru', class: 'Business' }, ctx);
    assert.equal(result.kind, 'ok', result.kind === 'error' ? result.message : '');
    assert.match(result.kind === 'ok' ? result.output : '', /Flights from BLR/);
  });
});

/** The Cleartrip shape: places as plain text under the box, a fare button holding the city already there. */
const plainSteps = (url: string): Step[] => [
  { kind: 'go_to', url: t(url) },
  { kind: 'click', target: { role: 'button', name: t('close (icon)') }, optional: true },
  { kind: 'wait_for', target: box('From') },
  { kind: 'type', target: box('From'), value: input('city') },
  { kind: 'choose', target: box('From'), value: input('city') },
  { kind: 'click', target: button('Search') },
  { kind: 'wait_for', text: t('Flights from') },
];

test('on the Cleartrip shape, choose skips the fare button already holding the city and takes the new option nearest the box', { skip }, async () => {
  await withBrowser(async (browser, ctx) => {
    const result = await replayer.replay(recipe({ steps: plainSteps(`${site.url}/?plain=1`) }), { city: 'New Delhi', class: 'Economy' }, ctx);
    assert.equal(result.kind, 'ok', result.kind === 'error' ? result.message : '');
    assert.match((await browser.observe()).text, /Flights from DEL/, 'the airport, the first new option under the box, not the fare button just under it');
  });
});

test('choose finds the new option even when more than 20 elements already on the page hold the value', { skip }, async () => {
  await withBrowser(async (browser, ctx) => {
    const result = await replayer.replay(recipe({ steps: plainSteps(`${site.url}/?plain=1&many=1`) }), { city: 'Delhi', class: 'Economy' }, ctx);
    assert.equal(result.kind, 'ok', result.kind === 'error' ? result.message : '');
    assert.match((await browser.observe()).text, /Flights from DEL/);
  });
});

test('choose stops and names the step when only an element already on the page holds the value', { skip }, async () => {
  await withBrowser(async (browser, ctx) => {
    const result = await replayer.replay(recipe({ steps: plainSteps(`${site.url}/?plain=1`) }), { city: 'Fares from New Delhi', class: 'Economy' }, ctx);
    assert.match(result.kind === 'error' ? result.message : '', /Step 5 of 7 \(choose \{city\} in textbox "From"\) does not fit: no option holding "Fares from New Delhi" appeared after the step before it; an element already on the page is not taken/);
    assert.doesNotMatch((await browser.observe()).text, /Flights from/);
  });
});

test('an optional dismissal click closes the pop-up when it comes and is skipped when it does not', { skip }, async () => {
  await withBrowser(async (browser, ctx) => {
    const shown = await replayer.replay(recipe({ steps: plainSteps(`${site.url}/?plain=1&popup=1`) }), { city: 'New Delhi', class: 'Economy' }, ctx);
    assert.equal(shown.kind, 'ok', shown.kind === 'error' ? shown.message : '');
    assert.doesNotMatch(shown.kind === 'ok' ? shown.output : '', /close \(icon\)/, 'the pop-up is gone');
    assert.match((await browser.observe()).text, /Flights from DEL/);
  });
  await withBrowser(async (browser, ctx) => {
    const none = await replayer.replay(recipe({ steps: plainSteps(`${site.url}/?plain=1`) }), { city: 'New Delhi', class: 'Economy' }, ctx);
    assert.equal(none.kind, 'ok', none.kind === 'error' ? none.message : '');
    assert.match((await browser.observe()).text, /Flights from DEL/);
  });
});

test("the success text is also found in what a field holds", { skip }, async () => {
  await withBrowser(async (_browser, ctx) => {
    const steps = plainSteps(`${site.url}/?plain=1`).slice(0, 5);
    const r = recipe({ steps, test: { startUrl: `${site.url}/`, inputs: { city: 'New Delhi', class: 'Economy' }, success: 'New Delhi, IN - Indira' } });
    const result = await replayer.replay(r, { city: 'New Delhi', class: 'Economy' }, ctx);
    assert.equal(result.kind, 'ok', result.kind === 'error' ? result.message : '');
  });
});

test('a step that does not fit stops the replay and names itself', { skip }, async () => {
  await withBrowser(async (_browser, ctx) => {
    const steps: Step[] = [{ kind: 'go_to', url: t(`${site.url}/`) }, { kind: 'click', target: button('Book') }];
    const result = await replayer.replay(recipe({ steps }), {}, ctx);
    assert.equal(result.kind, 'error');
    assert.match(result.kind === 'error' ? result.message : '', /Step 2 of 2 \(click button "Book"\) does not fit: 2 elements are button "Book"\. Steps 1 to 1 were done/);
  });
});

test('a click that changed nothing stops at the wait after it', { skip }, async () => {
  await withBrowser(async (_browser, ctx) => {
    const steps: Step[] = [{ kind: 'go_to', url: t(`${site.url}/`) }, { kind: 'click', target: button('Nothing') }, { kind: 'wait_for', target: button('Search') }];
    const result = await replayer.replay(recipe({ steps }), {}, ctx);
    assert.match(result.kind === 'error' ? result.message : '', /Step 3 of 3 \(wait for button "Search"\) does not fit: the page did not change after step 2/);
  });
});

test('Search before the origin is picked shows the wasted step as a stop', { skip }, async () => {
  await withBrowser(async (_browser, ctx) => {
    const steps: Step[] = [{ kind: 'go_to', url: t(`${site.url}/`) }, { kind: 'type', target: box('From'), value: input('city') }, { kind: 'click', target: button('Search') }, { kind: 'wait_for', text: t('Flights from') }];
    const result = await replayer.replay(recipe({ steps }), { city: 'New Delhi', class: '' }, ctx);
    assert.match(result.kind === 'error' ? result.message : '', /Step 4 of 4 \(wait for the text "Flights from"\) does not fit: the text "Flights from" did not appear/);
  });
});

test('the replay stays on the recipe site', { skip }, async () => {
  await withBrowser(async (_browser, ctx) => {
    const byInput = await replayer.replay(recipe({ inputs: [{ name: 'url', description: 'u', required: true }], steps: [{ kind: 'go_to', url: input('url') }] }), { url: site.otherUrl }, ctx);
    assert.match(byInput.kind === 'error' ? byInput.message : '', /A recipe stays on 127\.0\.0\.1; it may not open/);
    const byLink = await replayer.replay(recipe({ steps: [{ kind: 'go_to', url: t(`${site.url}/`) }, { kind: 'click', target: { role: 'link', name: t('Partner site') } }] }), {}, ctx);
    assert.match(byLink.kind === 'error' ? byLink.message : '', /Step 2 of 2 \(click link "Partner site"\) left 127\.0\.0\.1/);
  });
});

test('a password field stops the replay through the core tools', { skip }, async () => {
  await withBrowser(async (browser, ctx) => {
    const steps: Step[] = [{ kind: 'go_to', url: t(`${site.url}/`) }, { kind: 'type', target: box('Secret word'), value: t('hunter2') }];
    const result = await replayer.replay(recipe({ steps }), {}, ctx);
    assert.match(result.kind === 'error' ? result.message : '', /Step 2 of 2 .* does not fit: it would need the person \(password\)/);
    const field = (await browser.observe()).elements.find((e) => e.name === 'Secret word');
    assert.equal(field?.value ?? '', '');
  });
});

test('findStrict: exact, then one partial match', () => {
  const els = [
    { ref: 'e1', role: 'button', name: 'Search flights' },
    { ref: 'e2', role: 'button', name: 'Search' },
    { ref: 'e3', role: 'link', name: 'Search help' },
  ];
  assert.equal((findStrict(els, 'button', 'Search') as { ref: string }).ref, 'e2');
  assert.equal((findStrict(els, 'link', 'help') as { ref: string }).ref, 'e3');
  assert.equal(findStrict(els, 'button', 'Sea'), '2 elements partly match button "Sea" and none exactly');
  assert.equal(findStrict(els, 'checkbox', 'x'), 'there is no checkbox "x" on the page');
});

test('successFor swaps the test inputs for the ones given', () => {
  const r = { test: { startUrl: 'https://a.test/', inputs: { q: 'red shoes' }, success: 'You searched for: red shoes' } };
  assert.deepEqual(successFor(r, { q: 'boots' }), { text: 'You searched for: boots' });
  const p = successFor({ test: { ...r.test, success: '/searched for: red shoes$/' } }, { q: 'a.b' });
  assert.ok('pattern' in p && p.pattern.test('searched for: a.b') && !p.pattern.test('searched for: aXb'));
});

test('the safety check reads the steps', () => {
  const ok = recipe();
  assert.deepEqual(safetyCheck(ok), { ok: true });
  const refused = (over: Partial<Recipe>): string => {
    const result = safetyCheck({ ...ok, ...over });
    return result.ok ? 'ok' : result.message;
  };
  assert.match(refused({ scope: { kind: 'everywhere' } }), /not_one_site/);
  assert.match(refused({ scope: { kind: 'kind', siteKind: 'flights' } }), /not_one_site/);
  assert.match(refused({ steps: [{ kind: 'go_to', url: t('https://evil.example/') }] }), /other_host.*evil\.example/);
  assert.match(refused({ test: { ...ok.test, startUrl: 'https://evil.example/' } }), /other_host/);
  assert.match(refused({ steps: [{ kind: 'click', target: button('Pay now') }] }), /paying/);
  assert.match(refused({ steps: [{ kind: 'click', target: button('placeOrder') }] }), /paying/);
  assert.match(refused({ steps: [{ kind: 'type', target: box('Password'), value: t('x') }] }), /password/);
  assert.match(refused({ steps: [{ kind: 'click', target: button('Send message') }] }), /sending/);
  assert.match(refused({ steps: [{ kind: 'click', target: button('Delete account') }] }), /deleting/);
  assert.match(refused({ inputs: [{ name: 'card_number', description: 'x', required: true }] }), /paying/);
  // A script is text for the agent's computer and a saved file stays in the session's folder.
  assert.deepEqual(safetyCheck({ ...ok, steps: [{ kind: 'run_script', script: 'print(1)' }, { kind: 'save_file', path: 'pages/a.html' }] }), { ok: true });
  assert.match(refused({ steps: [{ kind: 'save_file', path: '../a.html' }] }), /bad_path/);
  assert.match(refused({ steps: [{ kind: 'save_file', path: '/etc/passwd' }] }), /bad_path/);
  // optional is only for a click that dismisses something.
  assert.deepEqual(safetyCheck({ ...ok, steps: [{ kind: 'click', target: button('close (icon)'), optional: true }] }), { ok: true });
  assert.deepEqual(safetyCheck({ ...ok, steps: [{ kind: 'click', target: button('Not now'), optional: true }] }), { ok: true });
  assert.match(refused({ steps: [{ kind: 'click', target: button('Search'), optional: true }] }), /optional.*step 1, click "Search"/);
  assert.match(refused({ steps: [{ kind: 'type', target: box('From'), value: t('x'), optional: true } as unknown as Step] }), /optional.*step 1, type/);
});

test('parseRecipeDraft takes the shape and refuses anything else', () => {
  const { id: _id, version: _v, score: _s, createdAt: _c, ...draft } = recipe();
  const parsed = parseRecipeDraft(JSON.parse(JSON.stringify(draft)), { fix: undefined });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.ok && parsed.value.status, 'draft');
  assert.equal(parsed.ok && parsed.value.on, false);
  const bad = (over: Record<string, unknown>): string => {
    const result = parseRecipeDraft({ ...draft, ...over });
    return result.ok ? 'ok' : result.message;
  };
  assert.match(bad({ name: 'Set Origin' }), /not a recipe name/);
  assert.match(bad({ steps: [{ kind: 'click', target: { role: 'button', name: { input: 'nope' } } }] }), /names input "nope", which the recipe does not declare/);
  assert.match(bad({ steps: [{ kind: 'eval', code: 'x' }] }), /kind must be one of/);
  assert.match(bad({ steps: [{ kind: 'click', target: { role: 'button', name: { text: 'a' } }, code: 'x' }] }), /unknown field: code/);
  assert.match(bad({ test: { ...draft.test, inputs: {} } }), /missing the required input "city"/);
  assert.match(bad({ steps: [] }), /at least one step/);
  assert.equal(bad({ steps: [{ kind: 'click', target: { role: 'button', name: { text: 'close' } }, optional: true }] }), 'ok');
  assert.match(bad({ steps: [{ kind: 'click', target: { role: 'button', name: { text: 'close' } }, optional: 'yes' }] }), /optional must be true/);
  assert.match(bad({ steps: [{ kind: 'type', target: { role: 'textbox', name: { text: 'From' } }, value: { text: 'x' }, optional: true }] }), /unknown field: optional/);
});
