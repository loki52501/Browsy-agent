// The dream job on both stores: files, and Postgres when BROWSY_TEST_DATABASE_URL names a test database.
// The model is scripted: each test says what its keep call answers and reads what it was asked.
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Item, ModelReply, ModelRequest, SessionId } from '../src/contracts.ts';
import { DREAM_TABLES, dreamPass, dreamView, fileDreamLog, pgDreamLog, startDreaming, undoChange, undoPass, type DreamLog } from '../src/memory/dream.ts';
import { openPgUserMemory, openUserMemory, USER_TABLES, type UserStore } from '../src/memory/userMemory.ts';
import { createMonitor } from '../src/monitor/index.ts';
import { createMemoryTelemetry } from '../src/monitor/store/memory.ts';
import { openPostgres, type Postgres } from '../src/postgres.ts';
import { createGateway } from '../src/gateway.ts';
import { startPanel } from '../src/panel/server.ts';
import { openRoster } from '../src/settings/users.ts';
import { openStore } from '../src/store.ts';

if (existsSync('.env')) process.loadEnvFile('.env');
const testDb = process.env.BROWSY_TEST_DATABASE_URL;
let shared: Promise<Postgres> | undefined;
const pg = (): Promise<Postgres> =>
  (shared ??= openPostgres(testDb!).then(async (db) => {
    await db.query(USER_TABLES);
    await db.query(DREAM_TABLES);
    return db;
  }));
process.on('beforeExit', () => void shared?.then((db) => db.close()).finally(() => (shared = undefined)));

type Stores = { userOf(chatId: number): UserStore; log: DreamLog };
type Side = { name: string; skip: string | false; make(t: TestContext): Promise<Stores> };
const SIDES: Side[] = [
  {
    name: 'files',
    skip: false,
    async make(t) {
      const dir = mkdtempSync(join(tmpdir(), 'browsy-dream-'));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      return { userOf: (chatId) => openUserMemory({ dataDir: dir, chatId }), log: fileDreamLog(dir) };
    },
  },
  {
    name: 'postgres',
    skip: testDb ? false : 'set BROWSY_TEST_DATABASE_URL to a test database to run the Postgres side',
    async make(t) {
      const db = await pg();
      // Each test is its own band of chat ids, so tests never see each other's rows.
      const base = 2_000_000 + Math.floor(Math.random() * 1_000_000_000) * 10;
      t.after(async () => {
        for (const table of ['browsy_users', 'browsy_history', 'browsy_dream_changes']) await db.query(`delete from ${table} where chat_id between $1 and $2`, [base, base + 9]);
      });
      return { userOf: (chatId) => openPgUserMemory({ db, chatId: base + chatId }), log: pgDreamLog(db) };
    },
  },
];

const said = (text: string, at = 1): Item => ({ kind: 'message', role: 'user', text, at });
const S1 = 's1' as SessionId;
const keep = (args: Record<string, unknown>): ModelReply => ({ text: '', calls: [{ id: 'k', name: 'keep', args: { notes: [], preferences: [], forget: [], ...args } }] }) as unknown as ModelReply;

/** A model that answers each call from `answer` and keeps every request it was sent. */
function scripted(answer: (req: ModelRequest) => ModelReply | Promise<ModelReply>) {
  const asked: ModelRequest[] = [];
  return {
    asked,
    sent: () => asked.map((req) => req.messages.map((m) => ('text' in m ? m.text : '')).join('\n')).join('\n'),
    complete: async (req: ModelRequest) => {
      asked.push(req);
      return answer(req);
    },
  };
}

async function monitorOn() {
  const dir = mkdtempSync(join(tmpdir(), 'browsy-dream-mon-'));
  const monitor = await createMonitor({ env: {}, dataDir: dir, codeVersion: 'test', store: createMemoryTelemetry(), settings: () => ({}) });
  assert.ok(monitor.store);
  return { monitor, store: monitor.store, done: () => rmSync(dir, { recursive: true, force: true }) };
}

for (const side of SIDES) {
  const sideTest = (name: string, fn: (t: TestContext, stores: Stores) => Promise<void>) => test(`${side.name}: ${name}`, { skip: side.skip }, async (t) => fn(t, await side.make(t)));

  sideTest('a pass writes a note from the history, its trace shows before and after, and the history is read once', async (t, { userOf, log }) => {
    const { monitor, store, done } = await monitorOn();
    t.after(done);
    const user = userOf(1);
    await user.writeNote('places/home', 'Lives in Chennai.');
    await user.remember(S1, said('Book two seats, aisle, at PVR Velachery like always'));
    await user.remember(S1, said('We moved to Bangalore last month'));
    const model = scripted(() =>
      keep({ notes: [{ path: 'places/home', content: 'Lives in Bangalore.', why: 'They said they moved.', from: [2] }], preferences: [{ key: 'seat', value: 'aisle', why: 'Asked for aisle.', from: [1] }] }),
    );

    const result = await dreamPass({ chatId: 1, user, complete: model.complete, log, telemetry: monitor.telemetry, signal: new AbortController().signal });
    assert.equal(result.kind, 'done');
    assert.equal((await user.readNote('places/home'))?.content, 'Lives in Bangalore.');
    assert.equal((await user.preferences()).seat, 'aisle');
    assert.match(model.sent(), /Lives in Chennai/, 'the model saw the current note');

    await monitor.flush();
    const trace = result.kind === 'done' ? result.changes[0]!.trace : '';
    const spans = await store.listSpans(trace);
    assert.equal(spans.find((s) => s.parentSpanId === null)?.name, 'dream 1');
    const note = spans.find((s) => s.name === 'dream note places/home');
    assert.deepEqual(note?.attrs.dream, { change: (note?.attrs.dream as { change: string }).change, target: { note: 'places/home' }, before: 'Lives in Chennai.', after: 'Lives in Bangalore.', why: 'They said they moved.', from: [{ session: S1, item: 1 }] });
    assert.ok(spans.some((s) => s.name === 'dream preference seat'));

    // Nothing new: the next pass asks nothing.
    assert.equal((await dreamPass({ chatId: 1, user, complete: model.complete, log, telemetry: monitor.telemetry, signal: new AbortController().signal })).kind, 'nothing');
    assert.equal(model.asked.length, 1);
  });

  sideTest('undo puts back the value from before, for one change and for a whole pass', async (t, { userOf, log }) => {
    const { monitor, done } = await monitorOn();
    t.after(done);
    const user = userOf(1);
    await user.writeNote('places/home', 'Lives in Chennai.');
    await user.remember(S1, said('We moved to Bangalore, and we are four now'));
    const model = scripted(() =>
      keep({ notes: [{ path: 'places/home', content: 'Lives in Bangalore.', why: 'moved', from: [1] }, { path: 'party', content: 'Party of four.', why: 'four now', from: [1] }] }),
    );
    const result = await dreamPass({ chatId: 1, user, complete: model.complete, log, telemetry: monitor.telemetry, signal: new AbortController().signal });
    assert.ok(result.kind === 'done');
    const home = result.changes.find((c) => 'note' in c.target && c.target.note === 'places/home')!;

    assert.equal((await undoChange(await log.change(home.id), userOf, log)).ok, true);
    assert.equal((await user.readNote('places/home'))?.content, 'Lives in Chennai.');
    assert.equal((await undoChange(await log.change(home.id), userOf, log)).ok, false, 'an undone change is not undone twice');

    await undoPass(home.trace, userOf, log);
    assert.equal(await user.readNote('party'), undefined, 'a note the pass made is gone');
    assert.equal((await user.readNote('places/home'))?.content, 'Lives in Chennai.');
  });

  sideTest('a message during a pass stops it, and nothing is written', async (t, { userOf, log }) => {
    const { monitor, done } = await monitorOn();
    t.after(done);
    const user = userOf(1);
    await user.remember(S1, said('Always book the aisle seat for me'));
    let dreaming: ReturnType<typeof startDreaming> | undefined;
    const model = scripted(async () => {
      dreaming!.wake();
      return keep({ preferences: [{ key: 'seat', value: 'aisle', why: 'said so', from: [1] }] });
    });
    dreaming = startDreaming({ people: () => [1], userOf, complete: model.complete, log, telemetry: monitor.telemetry, inFlight: () => 0, idleMs: 0, everyMs: 3_600_000, say: () => undefined });
    t.after(() => dreaming.stop());

    await dreaming.sweep();
    assert.equal(model.asked.length, 1);
    assert.ok(model.asked[0]!.signal?.aborted, 'the model call was told to stop');
    assert.deepEqual(await user.preferences(), {});
    assert.equal((await user.unread()).lines.length, 1, 'the cursor did not move');
  });

  sideTest("the Dream screen lists each pass with its changes, and the job's state", async (t, { userOf, log }) => {
    const { monitor, done } = await monitorOn();
    t.after(done);
    await userOf(1).remember(S1, said('Always book the aisle seat for me'));
    const model = scripted(() => keep({ preferences: [{ key: 'seat', value: 'aisle', why: 'said so', from: [1] }] }));
    let clock = 1_000;
    const dreaming = startDreaming({ people: () => [1], userOf, complete: model.complete, log, telemetry: monitor.telemetry, inFlight: () => 0, idleMs: 60_000, everyMs: 3_600_000, now: () => clock, say: () => undefined });
    t.after(() => dreaming.stop());
    assert.deepEqual(dreaming.status(), { running: false, lastRunAt: null, lastActive: 1_000, nextAt: 61_000, waitingFor: null, passes: [] });

    clock = 70_000;
    await dreaming.sweep();
    const status = dreaming.status();
    assert.equal(status.lastRunAt, 70_000);
    assert.equal(status.waitingFor, 'activity', 'after a full sweep it waits for the next message');
    assert.equal(status.nextAt, null);

    const view = await dreamView({ on: true, idleMinutes: 1, model: 'a:m', status: dreaming.status, log });
    const pass = view.passes.find((p) => p.trace === status.passes[0]!.trace);
    assert.ok(pass, 'the pass is listed by its trace');
    assert.equal(pass.outcome, 'done');
    assert.deepEqual(pass.changes.map((c) => [c.target, c.before, c.after, c.why, c.from]), [[{ preference: 'seat' }, null, 'aisle', 'said so', [{ session: S1, item: 0 }]]]);
  });

  sideTest("one person's pass never reads another's history", async (t, { userOf, log }) => {
    const { monitor, done } = await monitorOn();
    t.after(done);
    await userOf(1).remember(S1, said('A: I always fly from Chennai', 1));
    await userOf(2).remember(S1, said('B: I only take trains from Pune', 2));
    const model = scripted((req) => {
      const text = req.messages.map((m) => ('text' in m ? m.text : '')).join('\n');
      return keep({ notes: [{ path: 'travel', content: /Chennai/.test(text) ? 'Flies from Chennai.' : 'Takes trains from Pune.', why: 'said', from: [1] }] });
    });
    const dreaming = startDreaming({ people: () => [1, 2], userOf, complete: model.complete, log, telemetry: monitor.telemetry, inFlight: () => 0, idleMs: 0, everyMs: 3_600_000, say: () => undefined });
    t.after(() => dreaming.stop());
    await dreaming.sweep();

    assert.equal(model.asked.length, 2);
    for (const req of model.asked) {
      const text = req.messages.map((m) => ('text' in m ? m.text : '')).join('\n');
      assert.ok(/A: I always/.test(text) !== /B: I only/.test(text), 'each call holds one person only');
    }
    assert.equal((await userOf(1).readNote('travel'))?.content, 'Flies from Chennai.');
    assert.equal((await userOf(2).readNote('travel'))?.content, 'Takes trains from Pune.');
  });

  sideTest('a key or a password in the history never reaches a note, even when the model repeats it', async (t, { userOf, log }) => {
    const { monitor, done } = await monitorOn();
    t.after(done);
    const user = userOf(1);
    // Made at run time, so no key-shaped text is in the source.
    const apiKey = `sk-${'q7'.repeat(12)}`;
    const password = `hunter${Date.now() % 1000}zz`;
    await user.remember(S1, said(`My cleartrip password: ${password} and my key is ${apiKey}`));
    const model = scripted(() => keep({ notes: [{ path: 'sites/cleartrip', content: `Uses Cleartrip. password: ${password}. Key ${apiKey}.`, why: 'Keeps logging in.', from: [1] }] }));
    await dreamPass({ chatId: 1, user, complete: model.complete, log, telemetry: monitor.telemetry, signal: new AbortController().signal });

    assert.doesNotMatch(model.sent(), new RegExp(`${password}|${apiKey}`), 'the model was never sent them');
    const note = (await user.readNote('sites/cleartrip'))?.content ?? '';
    assert.match(note, /Uses Cleartrip/);
    assert.doesNotMatch(note, new RegExp(`${password}|${apiKey}`));
  });
}

const DEFAULTS = { lead: { endpoint: 'a', model: 'm' }, judge: { endpoint: 'a', model: 'm' } };
const ROUTER = { endpoints: () => [{ name: 'a', kind: 'anthropic' as const, contextTokens: 1000 }] };

test("the Trace screen's undo is a POST from the panel's own page", async (t) => {
  const undone: string[] = [];
  const server = await startPanel({ store: openStore({ defaults: DEFAULTS }), control: { start() {}, deliver() {}, stop() {} }, router: ROUTER, port: 0, dream: { view: () => dreamView({ on: true, idleMinutes: 20, model: 'm' }), undo: async (change) => (undone.push(change), { ok: true, message: 'Undone.' }), undoPass: async () => ({ ok: true, message: 'Undone.' }) } });
  t.after(() => server.close());
  const post = (headers: Record<string, string>) => fetch(`${server.url}/api/dream/undo`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ change: 'c1' }) });
  assert.equal((await post({})).status, 403);
  assert.equal((await post({ origin: 'https://evil.example' })).status, 403);
  const res = await post({ origin: server.url });
  assert.equal(res.status, 200);
  assert.deepEqual(undone, ['c1']);
});

test('/dream undo <trace> is the owner\'s alone', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'browsy-dream-gw-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sent: { chatId: number; text: string }[] = [];
  const undone: string[] = [];
  const gateway = createGateway({
    store: openStore({ defaults: DEFAULTS }),
    channel: { async run() {}, async send(to, text) { sent.push({ chatId: to.chatId, text }); return { messageId: sent.length }; }, async openThread() { return undefined; } },
    control: { start() {}, deliver() {}, stop() {} },
    router: ROUTER,
    roster: openRoster({ file: join(dir, 'users.json'), envIds: [1, 2] }),
    undoDream: async (trace) => (undone.push(trace), 'Undone.'),
  });
  t.after(() => gateway.dispose());
  const says = (chatId: number, text: string) => gateway.handle({ channel: { kind: 'telegram', chatId }, messageId: 1, text });
  await says(2, '/dream undo dream-x');
  assert.match(sent.at(-1)!.text, /Only the owner/);
  await says(1, '/dream undo dream-x');
  assert.deepEqual(undone, ['dream-x']);
  assert.equal(sent.at(-1)!.text, 'Undone.');
});
