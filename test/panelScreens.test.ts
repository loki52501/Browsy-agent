// CATScan's Fixer and Dream screens over the panel: what they read, that a write needs the panel's
// own page, and that nothing shown holds a key or a Notte link.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Fix, FixId, Flag, FlagId, TaskId } from '../src/contracts.ts';
import { dreamView, type DreamChange, type DreamLog } from '../src/memory/dream.ts';
import { startPanel, type PanelDream } from '../src/panel/server.ts';
import { openRecipeLibrary } from '../src/recipes/library.ts';
import { openStore } from '../src/store.ts';
import type { SpanRecord } from '../src/monitor/model.ts';
import type { Run } from '../src/watch/traces.ts';
import { fixerView, removeNote, removeRecipe } from '../src/watch/view.ts';

const DEFAULTS = { lead: { endpoint: 'a', model: 'm' }, judge: { endpoint: 'a', model: 'm' } };
const ROUTER = { endpoints: () => [{ name: 'a', kind: 'anthropic' as const, contextTokens: 1000 }] };
// Made at run time, so no key-shaped text is in the source.
const KEY = `sk-${'z9'.repeat(12)}`;
const NOTTE = 'https://api.notte.cc/sessions/abc/viewer?token=x';

const FLAG: Flag = { id: 'flag-1' as FlagId, task: 'task-1' as TaskId, site: 'shop.test', kind: 'loop', severity: 'high', evidence: ['s1'], status: 'fixed', at: 2_000 };
const FIXES: Fix[] = [
  { id: 'fix-a' as FixId, flag: FLAG.id, kind: 'recipe', what: `It looped; the key ${KEY} was in the page`, change: 'set_origin', status: 'accepted' },
];

const testSpan = { name: 'recipe_test', status: 'ok', attrs: { verdict: 'pass', runs: ['1: passed', '2: passed', `3: passed at ${NOTTE}`] } } as unknown as SpanRecord;

async function library() {
  const lib = openRecipeLibrary();
  await lib.addNote({ site: 'shop.test', text: 'Set the origin before searching.', at: 1_000 });
  await lib.addNote({ site: 'shop.test', text: `Log in with ${KEY}`, at: 1_500 });
  await lib.publish({
    name: 'set_origin',
    scope: { kind: 'site', host: 'shop.test' },
    problem: 'Search was pressed before the origin was set.',
    description: 'Sets the origin and searches.',
    inputs: [],
    steps: [{ kind: 'click', target: { role: 'button', name: { text: 'Search' } } }],
    test: { startUrl: 'https://shop.test/', inputs: {}, success: 'Flights from' },
    status: 'trial',
    on: true,
    from: { fix: 'fix-a' as FixId },
  });
  return lib;
}

const change = (over: Partial<DreamChange>): DreamChange => ({ id: 'c1', trace: 'dream-1', chatId: 5, target: { preference: 'seat' }, before: null, after: 'aisle', why: 'said so', from: [{ session: 's1' as never, item: 0 }], at: 3_000, ...over });
const memoryLog = (changes: DreamChange[]): DreamLog => ({
  add: async () => undefined,
  change: async (id) => changes.find((c) => c.id === id),
  pass: async (trace) => changes.filter((c) => c.trace === trace),
  recent: async (limit) => changes.toSorted((a, b) => b.at - a.at).slice(0, limit),
  undone: async () => undefined,
});

async function serve(t: { after(fn: () => Promise<void>): void }) {
  const lib = await library();
  const traces: string[] = [];
  const done: string[] = [];
  const dream: PanelDream = {
    view: () =>
      dreamView({
        on: true,
        idleMinutes: 20,
        model: 'a:m',
        status: () => ({ running: false, lastRunAt: 3_000, lastActive: 2_500, nextAt: null, waitingFor: 'activity', passes: [{ trace: 'dream-1', chatId: 5, at: 3_000, outcome: 'done', changes: 2 }, { trace: 'dream-2', chatId: 6, at: 3_500, outcome: 'stopped', changes: 0 }] }),
        log: memoryLog([change({}), change({ id: 'c2', target: { note: 'sites/shop' }, before: 'old', after: `Uses the key ${KEY}`, why: `seen at ${NOTTE}` })]),
      }),
    undo: async (id) => (done.push(`undo ${id}`), { ok: true, message: 'Undone.' }),
    undoPass: async (trace) => (done.push(`pass ${trace}`), { ok: true, message: 'Undone.' }),
  };
  const server = await startPanel({
    store: openStore({ defaults: DEFAULTS }),
    control: { start() {}, deliver() {}, stop() {} },
    router: ROUTER,
    port: 0,
    watch: {
      view: () => fixerView({ on: true, library: lib, flags: () => [FLAG], fixes: () => FIXES, getTrace: async (trace) => (traces.push(trace), { spans: [testSpan] } as unknown as Run) }),
      removeNote: (key) => removeNote(lib, key),
      removeRecipe: (name) => removeRecipe(lib, name),
    },
    dream,
  });
  t.after(() => server.close());
  const get = async (path: string) => (await fetch(`${server.url}${path}`)).json() as Promise<Record<string, unknown>>;
  const post = async (path: string, body: unknown, origin: string | null = server.url) => {
    const res = await fetch(`${server.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}) }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  return { lib, traces, done, get, post, url: server.url };
}

test('the Fixer screen shows the flags, the fixes with their repair trace and recipe test, and the library, scrubbed', async (t) => {
  const { get, traces } = await serve(t);
  const view = await get('/api/watch');
  const raw = JSON.stringify(view);
  assert.ok(!raw.includes(KEY) && !raw.includes('notte.cc'), 'no key or Notte link is shown');

  assert.equal(view.on, true);
  assert.deepEqual((view.flags as Flag[]).map((f) => [f.kind, f.severity, f.task, f.site, f.status]), [['loop', 'high', 'task-1', 'shop.test', 'fixed']]);
  const [fix] = view.fixes as Array<Record<string, unknown>>;
  assert.equal(fix!.trace, 'fix-flag-1');
  assert.equal(fix!.task, 'task-1');
  assert.deepEqual(traces, ['fix-flag-1'], 'the recipe test is read from the repair trace');
  assert.deepEqual((fix!.test as { verdict: string }).verdict, 'pass');
  assert.equal((fix!.test as { runs: string[] }).runs.length, 3);
  assert.equal((fix!.recipe as { id: string }).id, 'set_origin@1');
  assert.deepEqual((view.recipes as Array<Record<string, unknown>>).map((r) => [r.name, r.site, r.status, r.uses, r.passed]), [['set_origin', 'shop.test', 'trial', 0, 0]]);
  assert.deepEqual((view.notes as Array<{ at: number }>).map((n) => n.at), [1_500, 1_000], 'newest note first');
});

test('taking a site note or recipe out needs the panel page, is kept, and agents stop getting it', async (t) => {
  const { lib, get, post, url } = await serve(t);
  const keys = ((await get('/api/watch')).notes as Array<{ key: string; at: number }>);
  const note = { key: keys.find((n) => n.at === 1_000)!.key };
  const secret = { key: keys.find((n) => n.at === 1_500)!.key };
  assert.equal((await post('/api/watch/notes/remove', note, null)).status, 403);
  assert.equal((await post('/api/watch/notes/remove', note, 'https://evil.example')).status, 403);
  assert.equal((await post('/api/watch/notes/remove', {}, url)).status, 400);
  assert.equal((await post('/api/watch/notes/remove', { key: 'nope' }, url)).status, 409);
  assert.equal((await post('/api/watch/notes/remove', note)).status, 200);
  assert.equal((await post('/api/watch/notes/remove', note)).status, 409, 'it is out already');
  assert.deepEqual((await lib.forSite('shop.test')).notes.map((n) => n.at), [1_500]);
  assert.equal((await post('/api/watch/notes/remove', secret)).status, 200, 'a note whose shown text was scrubbed is still found by its key');
  assert.deepEqual((await lib.forSite('shop.test')).notes, []);
  assert.deepEqual(((await get('/api/watch')).dropped as Array<{ at: number; droppedAt: number }>).map((n) => n.at), [1_500, 1_000], 'the removal is shown, not silent');

  assert.equal((await post('/api/watch/recipes/remove', { name: 'set_origin' }, null)).status, 403);
  assert.equal((await post('/api/watch/recipes/remove', { name: 'set_origin' })).status, 200);
  assert.deepEqual(lib.recipesFor('shop.test'), []);
  assert.equal(lib.versions('set_origin')[0]!.status, 'retired', 'the version is kept, retired');
  assert.equal((await post('/api/watch/recipes/remove', { name: 'set_origin' })).status, 409);
});

test('a site note taken out stays out after the library is read again from its log', async () => {
  const lines: unknown[] = [];
  const file = { read: () => lines as never[], append: (line: unknown) => void lines.push(line) };
  const lib = openRecipeLibrary({ file: file as never });
  await lib.addNote({ site: 'a.test', text: 'x', at: 1 });
  await lib.dropNote({ site: 'a.test', text: 'x', at: 1 });
  const again = openRecipeLibrary({ file: file as never });
  assert.deepEqual(again.notes(), []);
  assert.deepEqual(again.dropped().map((n) => n.text), ['x']);
});

test('the Dream screen shows the job, each pass with its changes, scrubbed, and undoes a change or a pass from the panel page only', async (t) => {
  const { get, post, done } = await serve(t);
  const view = await get('/api/dream');
  const raw = JSON.stringify(view);
  assert.ok(!raw.includes(KEY) && !raw.includes('notte.cc'), 'no key or Notte link is shown');
  assert.deepEqual([view.on, view.idleMinutes, view.model], [true, 20, 'a:m']);
  const passes = view.passes as Array<{ trace: string; outcome: string; changes: DreamChange[] }>;
  assert.deepEqual(passes.map((p) => [p.trace, p.outcome, p.changes.length]), [['dream-2', 'stopped', 0], ['dream-1', 'done', 2]]);

  assert.equal((await post('/api/dream/undo-pass', { trace: 'dream-1' }, null)).status, 403);
  assert.equal((await post('/api/dream/undo-pass', { trace: 'dream-1' }, 'https://evil.example')).status, 403);
  assert.equal((await post('/api/dream/undo-pass', {})).status, 400);
  assert.equal((await post('/api/dream/undo-pass', { trace: 'dream-1' })).status, 200);
  assert.equal((await post('/api/dream/undo', { change: 'c1' }, null)).status, 403);
  assert.equal((await post('/api/dream/undo', { change: 'c1' })).status, 200);
  assert.deepEqual(done, ['pass dream-1', 'undo c1']);
});

test('without the screens wired, their routes answer 404', async (t) => {
  const server = await startPanel({ store: openStore({ defaults: DEFAULTS }), control: { start() {}, deliver() {}, stop() {} }, router: ROUTER, port: 0 });
  t.after(() => server.close());
  assert.equal((await fetch(`${server.url}/api/watch`)).status, 404);
  assert.equal((await fetch(`${server.url}/api/dream/undo-pass`, { method: 'POST', headers: { origin: server.url }, body: '{}' })).status, 404);
});
