// The event log, the recipe library with its site notes, and the watch logs (flags, fixes, baselines)
// on both of their stores: files, and Postgres when BROWSY_TEST_DATABASE_URL names a test database.
// Each test writes, restarts (opens the store again) and reads back what it wrote.
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openPgEventLog, openPgLog, PG_TABLES, type Flushing } from '../src/pgLog.ts';
import { openPostgres, type Postgres } from '../src/postgres.ts';
import { openRecipeLibrary } from '../src/recipes/library.ts';
import type { RecipeDraft } from '../src/recipes/parse.ts';
import { openStore, type EventLog } from '../src/store.ts';
import { openBaselines } from '../src/watch/baseline.ts';
import type { LogPlace } from '../src/watch/jsonl.ts';
import { openLog } from '../src/watch/jsonl.ts';
import type { EventBody, Fix, Flag, ModelChoice, Role, TaskId } from '../src/contracts.ts';

if (existsSync('.env')) process.loadEnvFile('.env');
const testDb = process.env.BROWSY_TEST_DATABASE_URL;
let shared: Promise<Postgres> | undefined;
const pg = (): Promise<Postgres> => (shared ??= openPostgres(testDb!));
process.on('beforeExit', () => void shared?.then((db) => db.close()).finally(() => (shared = undefined)));

type Kind = 'recipes' | 'flags' | 'fixes' | 'baselines';
/** A store of each kind. Each call opens the store again, as a restart does. `settle` waits for writes still on their way. */
type Stores = {
  events(): Promise<{ file?: string; log?: EventLog }>;
  log(kind: Kind): Promise<LogPlace<never>>;
  settle(): Promise<void>;
  /** Postgres only: the chat id kept with each event, by seq. */
  chatIds?(): Promise<Map<number, number | null>>;
};
type Side = { name: string; skip: string | false; make(t: TestContext): Promise<Stores> };

const SIDES: Side[] = [
  {
    name: 'files',
    skip: false,
    async make(t) {
      const dir = mkdtempSync(join(tmpdir(), 'browsy-stores-'));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      return { events: async () => ({ file: join(dir, 'events.jsonl') }), log: async (kind) => join(dir, 'watch', `${kind}.jsonl`), settle: async () => undefined };
    },
  },
  {
    name: 'postgres',
    skip: testDb ? false : 'set BROWSY_TEST_DATABASE_URL to a test database to run the Postgres side',
    async make(t) {
      const db = await pg();
      // Each test has its own tables, dropped after it, so tests never see each other's rows.
      const band = `browsy_t${Math.floor(Math.random() * 1e9)}`;
      const table = (kind: keyof typeof PG_TABLES) => `${band}_${kind}`;
      const open: Flushing[] = [];
      const settle = async () => void (await Promise.all(open.map((store) => store.flush())));
      t.after(async () => {
        await settle();
        for (const kind of Object.keys(PG_TABLES) as (keyof typeof PG_TABLES)[]) await db.query(`drop table if exists ${table(kind)}`);
      });
      return {
        async events() {
          const log = await openPgEventLog(db, { table: table('events') });
          open.push(log);
          return { log };
        },
        async log(kind) {
          const log = await openPgLog(db, kind, { table: table(kind) });
          open.push(log);
          return log as unknown as LogPlace<never>;
        },
        settle,
        async chatIds() {
          const { rows } = await db.query<{ seq: string; chat_id: string | null }>(`select seq, chat_id from ${table('events')} order by seq`);
          return new Map(rows.map((row) => [Number(row.seq), row.chat_id === null ? null : Number(row.chat_id)]));
        },
      };
    },
  },
];

const DEFAULTS: Record<Role, ModelChoice> = { lead: { endpoint: 'anthropic', model: 'claude-big' }, judge: { endpoint: 'anthropic', model: 'claude-small' } };
const T1 = 't1' as TaskId;
const T2 = 't2' as TaskId;
const created = (taskId: TaskId, chatId: number): EventBody => ({ type: 'task.created', taskId, title: `Task ${taskId}`, request: 'do it', channel: { kind: 'telegram', chatId }, model: DEFAULTS.lead });

const draft = (over: Partial<RecipeDraft> = {}): RecipeDraft => ({
  name: 'set_origin',
  scope: { kind: 'site', host: 'shop.test' },
  problem: 'Search was pressed before the origin was set.',
  description: 'Sets the origin and searches.',
  inputs: [{ name: 'city', description: 'Where from', required: true }],
  steps: [{ kind: 'click', target: { role: 'button', name: { text: 'Search' } } }],
  test: { startUrl: 'https://shop.test/', inputs: { city: 'Goa' }, success: 'Flights from' },
  status: 'draft',
  on: false,
  from: {},
  ...over,
});

for (const side of SIDES) {
  test(`${side.name}: the event log comes back after a restart, in order, and seq goes on from it`, { skip: side.skip }, async (t) => {
    const stores = await side.make(t);
    let clock = 100;
    const first = openStore({ ...(await stores.events()), defaults: DEFAULTS, now: () => clock++ });
    first.append(created(T1, 5));
    first.append({ type: 'task.started', taskId: T1 });
    first.append(created(T2, 7));
    first.append({ type: 'clarify.asked', chatId: 7, text: 'Which one?', candidates: [T2] });
    first.append({ type: 'settings.model', role: 'judge', choice: DEFAULTS.lead });
    first.append({ type: 'task.done', taskId: T1, answer: 'ok' });
    await stores.settle();

    const second = openStore({ ...(await stores.events()), defaults: DEFAULTS });
    assert.deepEqual(second.events(), first.events());
    assert.equal(second.state().tasks.get(T1)?.answer, 'ok');
    assert.equal(second.state().tasks.get(T1)?.createdAt, 100);
    assert.equal(second.state().tasks.get(T2)?.channel.chatId, 7);
    assert.deepEqual(second.state().models.judge, DEFAULTS.lead);
    assert.deepEqual(second.events({ taskId: T1 }).map((e) => e.seq), [1, 2, 6]);
    assert.equal(second.append({ type: 'task.started', taskId: T2 }).seq, 7);
    await stores.settle();

    const third = openStore({ ...(await stores.events()), defaults: DEFAULTS });
    assert.deepEqual(third.events().map((e) => e.seq), [1, 2, 3, 4, 5, 6, 7]);
    assert.equal(third.state().tasks.get(T2)?.status, 'running');
  });

  test(`${side.name}: the recipe library and its site notes come back after a restart`, { skip: side.skip }, async (t) => {
    const stores = await side.make(t);
    const file = await stores.log('recipes');
    const library = openRecipeLibrary({ file, now: () => 42 });
    const one = await library.publish({ ...draft(), status: 'trial', on: true });
    const two = await library.publish({ ...draft({ description: 'Better.' }), status: 'trial', on: true });
    await library.setStatus(one.id, 'retired');
    await library.record(two.id, true);
    await library.record(two.id, false);
    await library.addNote({ site: 'shop.test', text: 'The origin box needs a pick from its list.', at: 7 });
    await library.setOn('all', false);
    await stores.settle();

    const again = openRecipeLibrary({ file: await stores.log('recipes') });
    assert.deepEqual(again.versions(), library.versions());
    assert.equal(again.get(one.id)?.status, 'retired');
    assert.deepEqual(again.get(two.id)?.score, { uses: 2, passed: 1 });
    assert.deepEqual(again.notes(), [{ site: 'shop.test', text: 'The origin box needs a pick from its list.', at: 7 }]);
    assert.equal(again.allOn(), false);
  });

  test(`${side.name}: baselines come back after a restart, the latest per site and job`, { skip: side.skip }, async (t) => {
    const stores = await side.make(t);
    const baselines = openBaselines(await stores.log('baselines'));
    baselines.learn('shop.test', 'search', { steps: 10, tokens: 1000, ms: 2000 });
    baselines.learn('shop.test', 'search', { steps: 20, tokens: 3000, ms: 4000 });
    baselines.learn('other.test', 'pay', { steps: 4, tokens: 400, ms: 800 });
    await stores.settle();

    const again = openBaselines(await stores.log('baselines'));
    assert.deepEqual(again.get('shop.test', 'search'), { site: 'shop.test', job: 'search', steps: 15, tokens: 2000, ms: 3000, runs: 2 });
    assert.deepEqual(again.all(), baselines.all());
  });

  test(`${side.name}: flags and fixes come back after a restart, oldest first`, { skip: side.skip }, async (t) => {
    const stores = await side.make(t);
    const flag = { id: 'f1', task: T1, kind: 'over_baseline', severity: 'low', status: 'open', site: 'shop.test' } as unknown as Flag;
    const fix = { id: 'x1', flag: 'f1', status: 'proposed' } as unknown as Fix;
    const flags = openLog<Flag>(await stores.log('flags'));
    const fixes = openLog<Fix>(await stores.log('fixes'));
    flags.append(flag);
    flags.append({ ...flag, status: 'fixed' } as Flag);
    fixes.append(fix);
    await stores.settle();

    assert.deepEqual(openLog<Flag>(await stores.log('flags')).read(), [flag, { ...flag, status: 'fixed' }]);
    assert.deepEqual(openLog<Fix>(await stores.log('fixes')).read(), [fix]);
  });
}

test('postgres: each event row carries its person, so one person\'s events can be read alone', { skip: SIDES[1]!.skip }, async (t) => {
  const stores = await SIDES[1]!.make(t);
  const store = openStore({ ...(await stores.events()), defaults: DEFAULTS });
  store.append(created(T1, 5));
  store.append({ type: 'task.started', taskId: T1 });
  store.append(created(T2, 7));
  store.append({ type: 'channel.sent', taskId: T2, channel: { kind: 'telegram', chatId: 7 }, messageId: 1 });
  store.append({ type: 'clarify.asked', chatId: 7, text: 'Which one?', candidates: [T2] });
  store.append({ type: 'settings.model', role: 'judge', choice: DEFAULTS.lead });
  store.append({ type: 'task.done', taskId: T1, answer: 'ok' });
  await stores.settle();
  assert.deepEqual([...(await stores.chatIds!()).entries()], [
    [1, 5],
    [2, 5],
    [3, 7],
    [4, 7],
    [5, 7],
    [6, null],
    [7, 5],
  ]);
});
