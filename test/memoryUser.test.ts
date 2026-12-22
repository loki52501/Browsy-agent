import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openPgUserMemory, openUserMemory, USER_TABLES, type UserStore } from '../src/memory/userMemory.ts';
import { openPostgres, type Postgres } from '../src/postgres.ts';
import type { Item, SessionId } from '../src/contracts.ts';
import { randomBytes } from 'node:crypto';
import { newHistoryKey, parseHistoryKey, seal, unseal, type HistoryKey } from '../src/memory/historyKey.ts';

/** A key made at run time, so no key-shaped text is in the source. */
const freshKey = (): HistoryKey => parseHistoryKey(newHistoryKey());

function dataDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'browsy-user-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Everything written under a folder, so a test can say what is and is not on disk. */
function onDisk(dir: string): string {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => readFileSync(join(entry.parentPath, entry.name), 'utf8'))
    .join('\n');
}

// The Postgres side runs against a test database named by BROWSY_TEST_DATABASE_URL (in .env), never Browsy's own.
if (existsSync('.env')) process.loadEnvFile('.env');
const testDb = process.env.BROWSY_TEST_DATABASE_URL;
let shared: Promise<Postgres> | undefined;
const pg = (): Promise<Postgres> =>
  (shared ??= openPostgres(testDb!).then(async (db) => {
    await db.query(USER_TABLES);
    return db;
  }));
process.on('beforeExit', () => void shared?.then((db) => db.close()).finally(() => (shared = undefined)));

/** A store of each kind: `open` gives one person's memory, and opening it again is a restart. `kept` is all that store holds. */
type Side = { name: string; skip: string | false; make(t: TestContext): Promise<{ open(chatId: number, now?: () => number, key?: HistoryKey): UserStore; kept(): Promise<string> }> };
const SIDES: Side[] = [
  {
    name: 'files',
    skip: false,
    async make(t) {
      const dir = dataDir(t);
      return { open: (chatId, now, key) => openUserMemory({ dataDir: dir, chatId, ...(now ? { now } : {}), ...(key ? { key } : {}) }), kept: async () => onDisk(dir) };
    },
  },
  {
    name: 'postgres',
    skip: testDb ? false : 'set BROWSY_TEST_DATABASE_URL to a test database to run the Postgres side',
    async make(t) {
      const db = await pg();
      // Each test is its own band of chat ids, so tests never see each other's rows.
      const base = 1_000_000 + Math.floor(Math.random() * 1_000_000_000) * 10;
      const ids = (chatId: number) => base + ((chatId % 10) + 10) % 10;
      t.after(async () => {
        await db.query('delete from browsy_users where chat_id between $1 and $2', [base, base + 9]);
        await db.query('delete from browsy_history where chat_id between $1 and $2', [base, base + 9]);
      });
      const open = (chatId: number, now?: () => number, key?: HistoryKey): UserStore => {
        const memory = openPgUserMemory({ db, chatId: ids(chatId), ...(now ? { now } : {}), ...(key ? { key } : {}) });
        // The profile says the chat id the test asked for, so the same assertions hold on both sides.
        return { ...memory, getProfile: async () => ({ ...(await memory.getProfile()), chatId }), setProfile: async (patch) => ({ ...(await memory.setProfile(patch)), chatId }) };
      };
      const kept = async () => {
        const users = await db.query<{ doc: unknown }>('select doc from browsy_users where chat_id between $1 and $2', [base, base + 9]);
        const history = await db.query<{ text: string }>('select text from browsy_history where chat_id between $1 and $2', [base, base + 9]);
        return [...users.rows.map((r) => JSON.stringify(r.doc)), ...history.rows.map((r) => r.text)].join('\n');
      };
      return { open, kept };
    },
  },
];

for (const side of SIDES) {
const sideTest = (name: string, fn: (t: TestContext, store: Awaited<ReturnType<Side['make']>>) => Promise<void>) =>
  test(`${side.name}: ${name}`, { skip: side.skip }, async (t) => fn(t, await side.make(t)));

sideTest('a new chat has a profile with no name, and what is set survives a restart', async (t, { open, kept }) => {
  const memory = open(5);
  assert.deepEqual(await memory.getProfile(), { chatId: 5 });

  assert.deepEqual(await memory.setProfile({ name: 'Lokeshwaran' }), { chatId: 5, name: 'Lokeshwaran' });
  assert.deepEqual(await memory.setProfile({ callMe: 'Loki' }), { chatId: 5, name: 'Lokeshwaran', callMe: 'Loki' });

  assert.deepEqual(await open(5).getProfile(), { chatId: 5, name: 'Lokeshwaran', callMe: 'Loki' });
});

sideTest('each chat id is its own person', async (t, { open, kept }) => {
  const one = open(5);
  const other = open(-1006);
  await one.setProfile({ name: 'Loki' });
  await one.setPreference('seat', 'aisle');
  await one.writeNote('films', 'Likes IMAX.');

  assert.deepEqual(await other.getProfile(), { chatId: -1006 });
  assert.deepEqual(await other.preferences(), {});
  assert.deepEqual(await other.searchNotes('imax'), []);
});

sideTest('preferences are one JSON object that keeps nested values', async (t, { open, kept }) => {
  const memory = open(5);
  await memory.setPreference('seat', 'aisle');
  await memory.setPreference('cinema', { city: 'San Jose', formats: ['IMAX', '70mm'] });
  await memory.setPreference('seat', 'window');

  const expected = { seat: 'window', cinema: { city: 'San Jose', formats: ['IMAX', '70mm'] } };
  assert.deepEqual(await memory.preferences(), expected);
  assert.deepEqual(await open(5).preferences(), expected);
});

sideTest('a note counts its revisions, and writing the same content again is not a new one', async (t, { open, kept }) => {
  let clock = 1000;
  const memory = open(5, () => clock);

  assert.deepEqual(await memory.writeNote('sites/cleartrip', 'Close the login pop-up first.'), {
    path: 'sites/cleartrip',
    content: 'Close the login pop-up first.',
    revision: 1,
    updatedAt: 1000,
  });
  clock = 2000;
  const second = { path: 'sites/cleartrip', content: 'Close the login pop-up, then search.', revision: 2, updatedAt: 2000 };
  assert.deepEqual(await memory.writeNote('sites/cleartrip', 'Close the login pop-up, then search.'), second);
  clock = 3000;
  assert.deepEqual(await memory.writeNote('sites/cleartrip', 'Close the login pop-up, then search.'), second);

  assert.deepEqual(await open(5).readNote('sites/cleartrip'), second);
  assert.equal(await memory.readNote('sites/unknown'), undefined);
  await assert.rejects(memory.writeNote('  ', 'no path'));
});

sideTest('searchNotes is a plain text match on path and content, newest first', async (t, { open, kept }) => {
  let clock = 0;
  const memory = open(5, () => ++clock);
  await memory.writeNote('films/dune', 'Wants the 3pm IMAX showing.');
  await memory.writeNote('sites/cleartrip', 'Close the pop-up before searching.');
  await memory.writeNote('films/taste', 'Prefers imax over standard screens.');

  const paths = async (query: string): Promise<string[]> => (await memory.searchNotes(query)).map((note) => note.path);
  assert.deepEqual(await paths('IMAX'), ['films/taste', 'films/dune']);
  assert.deepEqual(await paths('showing imax'), ['films/dune']);
  assert.deepEqual(await paths('cleartrip'), ['sites/cleartrip']);
  assert.deepEqual(await paths('big screens'), []);
  assert.deepEqual(await paths(''), ['films/taste', 'sites/cleartrip', 'films/dune']);
});

sideTest('forget removes a note or a preference, from the answers and from what is stored', async (t, { open, kept }) => {
  const memory = open(5);
  await memory.writeNote('health', 'Allergic to peanuts.');
  await memory.writeNote('films', 'Likes IMAX.');
  await memory.setPreference('home-address', '12 Elm Street');
  await memory.setPreference('seat', 'aisle');
  assert.match((await kept()), /peanuts/);
  assert.match((await kept()), /Elm Street/);

  await memory.forget({ note: 'health' });
  await memory.forget({ preference: 'home-address' });
  await memory.forget({ note: 'never written' });

  assert.equal(await memory.readNote('health'), undefined);
  assert.deepEqual((await memory.searchNotes('')).map((note) => note.path), ['films']);
  assert.deepEqual(await memory.preferences(), { seat: 'aisle' });
  assert.doesNotMatch((await kept()), /peanuts/);
  assert.doesNotMatch((await kept()), /Elm Street/);
});

sideTest('searchHistory finds what was said and done, with its session and place in it', async (t, { open, kept }) => {
  const memory = open(5);
  const monday = 'sess-monday' as SessionId;
  const tuesday = 'sess-tuesday' as SessionId;
  const at = 1;
  const items: [SessionId, Item][] = [
    [monday, { kind: 'message', role: 'user', text: 'Find Dune showings in San Jose', at }],
    [monday, { kind: 'reasoning', provider: 'openai', sealed: { encrypted_content: 'dune-in-sealed-reasoning' }, at }],
    [monday, { kind: 'tool_call', id: 'c1', name: 'navigate', args: { url: 'https://cinema.example/dune' }, at }],
    [tuesday, { kind: 'message', role: 'user', text: 'book a table for two', at }],
    [monday, { kind: 'tool_result', callId: 'c1', result: { kind: 'ok', output: `${'Listings. '.repeat(40)}Dune plays at 3pm in IMAX.${' More.'.repeat(60)}` }, at }],
    [tuesday, { kind: 'message', role: 'assistant', text: 'The table is booked for 7pm.', at }],
  ];
  for (const [session, item] of items) await memory.remember(session, item);

  const reopened = open(5);
  const hits = await reopened.searchHistory('dune');
  assert.deepEqual(hits.map(({ session, item }) => ({ session, item })), [
    { session: monday, item: 3 },
    { session: monday, item: 2 },
    { session: monday, item: 0 },
  ]);
  assert.equal(hits[2]?.snippet, 'Find Dune showings in San Jose');
  assert.match(hits[0]?.snippet ?? '', /Dune plays at 3pm in IMAX\./);
  assert.ok((hits[0]?.snippet.length ?? 0) < 250, 'a snippet is a short cut around the match, not the whole page');

  assert.deepEqual(
    (await reopened.searchHistory('TABLE booked')).map(({ session, item }) => ({ session, item })),
    [{ session: tuesday, item: 1 }],
  );
  assert.deepEqual(await reopened.searchHistory('flights to paris'), []);
  assert.deepEqual(await reopened.searchHistory('   '), []);
  assert.deepEqual(await open(6).searchHistory('dune'), []);
});

sideTest('with a history key, history is stored encrypted and still found; old plain lines still read', async (t, { open, kept }) => {
  const key = freshKey();
  const session = 'sess-1' as SessionId;
  await open(5).remember(session, { kind: 'message', role: 'user', text: 'Book the Lisbon flight before Friday', at: 1 });
  await open(5, undefined, key).remember(session, { kind: 'message', role: 'user', text: 'My passport number is X1234567', at: 2 });

  assert.match(await kept(), /Lisbon/, 'the line from before the key stays as it was');
  assert.doesNotMatch(await kept(), /passport|X1234567/, 'nothing said under the key is stored in the clear');
  assert.match(await kept(), /enc:v1:/);

  const withKey = open(5, undefined, key);
  assert.deepEqual((await withKey.searchHistory('passport')).map((hit) => [hit.item, hit.snippet]), [[1, 'My passport number is X1234567']]);
  assert.deepEqual((await withKey.searchHistory('lisbon')).map((hit) => hit.item), [0]);
  assert.deepEqual(await open(5).searchHistory('passport'), [], 'without the key a sealed line is not read');
  assert.deepEqual(await open(5, undefined, freshKey()).searchHistory('passport'), [], 'nor with another key');
  assert.deepEqual(await open(6, undefined, key).searchHistory('passport'), [], 'nor by another person with the same key');
});

sideTest('person A cannot read person B\'s memory or history', async (t, { open, kept }) => {
  const key = freshKey();
  for (const k of [undefined, key]) {
    const a = open(1, undefined, k);
    const b = open(2, undefined, k);
    await b.setProfile({ name: 'Bea' });
    await b.setPreference('card', 'ends 4242');
    await b.writeNote('health', 'Allergic to peanuts.');
    await b.remember('sess-b' as SessionId, { kind: 'message', role: 'user', text: 'Send flowers to Carol on Main Street', at: 1 });

    assert.deepEqual(await a.getProfile(), { chatId: 1 });
    assert.deepEqual(await a.preferences(), {});
    assert.deepEqual(await a.searchNotes(''), []);
    assert.equal(await a.readNote('health'), undefined);
    assert.deepEqual(await a.searchHistory('flowers'), []);
    assert.equal((await b.searchHistory('flowers')).length > 0, true, 'B reads their own');
  }
});

sideTest('two agents working for the same person do not overwrite each other', async (t, { open, kept }) => {
  const worker = open(5);
  const orchestrator = open(5);
  await Promise.all([
    worker.setPreference('seat', 'aisle'),
    orchestrator.writeNote('films', 'Likes IMAX.'),
    worker.setProfile({ name: 'Loki' }),
    orchestrator.setPreference('city', 'San Jose'),
  ]);

  const fresh = open(5);
  assert.deepEqual(await fresh.getProfile(), { chatId: 5, name: 'Loki' });
  assert.deepEqual(await fresh.preferences(), { seat: 'aisle', city: 'San Jose' });
  assert.equal((await fresh.readNote('films'))?.content, 'Likes IMAX.');
});

}

test('a damaged memory file is an error, not a fresh start', async (t) => {
  const dir = dataDir(t);
  const memory = openUserMemory({ dataDir: dir, chatId: 5 });
  await memory.setProfile({ name: 'Loki' });
  const file = join(dir, 'users', '5', 'user.json');
  const damaged = '{"profile": {"name": "Lo';
  writeFileSync(file, damaged);

  await assert.rejects(memory.getProfile());
  await assert.rejects(memory.setPreference('seat', 'aisle'));
  assert.equal(readFileSync(file, 'utf8'), damaged, 'the damaged file is left for a person to repair');
});

test('BROWSY_HISTORY_KEY is 32 bytes as base64 or hex, and a wrong one is refused without being echoed', () => {
  const raw = randomBytes(32);
  assert.deepEqual(Buffer.from(parseHistoryKey(raw.toString('base64'))), raw);
  assert.deepEqual(Buffer.from(parseHistoryKey(raw.toString('hex'))), raw);
  const short = randomBytes(16).toString('hex');
  assert.throws(() => parseHistoryKey(short), (error: Error) => /32 bytes/.test(error.message) && !error.message.includes(short));
  const key = freshKey();
  const sealed = seal(key, 5, 'hello');
  assert.notEqual(sealed, seal(key, 5, 'hello'), 'a fresh nonce each time');
  assert.equal(unseal(key, 5, sealed), 'hello');
  assert.equal(unseal(key, 6, sealed), undefined, 'bound to the chat id');
  assert.equal(unseal(key, 5, sealed.slice(0, -4) + 'AAAA'), undefined, 'a changed line does not open');
  assert.equal(unseal(undefined, 5, 'plain words'), 'plain words');
});
