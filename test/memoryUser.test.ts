import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openUserMemory } from '../src/memory/userMemory.ts';
import type { Item, SessionId } from '../src/contracts.ts';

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

test('a new chat has a profile with no name, and what is set survives a restart', async (t) => {
  const dir = dataDir(t);
  const memory = openUserMemory({ dataDir: dir, chatId: 5 });
  assert.deepEqual(await memory.getProfile(), { chatId: 5 });

  assert.deepEqual(await memory.setProfile({ name: 'Lokeshwaran' }), { chatId: 5, name: 'Lokeshwaran' });
  assert.deepEqual(await memory.setProfile({ callMe: 'Loki' }), { chatId: 5, name: 'Lokeshwaran', callMe: 'Loki' });

  assert.deepEqual(await openUserMemory({ dataDir: dir, chatId: 5 }).getProfile(), { chatId: 5, name: 'Lokeshwaran', callMe: 'Loki' });
});

test('each chat id is its own person', async (t) => {
  const dir = dataDir(t);
  const one = openUserMemory({ dataDir: dir, chatId: 5 });
  const other = openUserMemory({ dataDir: dir, chatId: -1006 });
  await one.setProfile({ name: 'Loki' });
  await one.setPreference('seat', 'aisle');
  await one.writeNote('films', 'Likes IMAX.');

  assert.deepEqual(await other.getProfile(), { chatId: -1006 });
  assert.deepEqual(await other.preferences(), {});
  assert.deepEqual(await other.searchNotes('imax'), []);
});

test('preferences are one JSON object that keeps nested values', async (t) => {
  const dir = dataDir(t);
  const memory = openUserMemory({ dataDir: dir, chatId: 5 });
  await memory.setPreference('seat', 'aisle');
  await memory.setPreference('cinema', { city: 'San Jose', formats: ['IMAX', '70mm'] });
  await memory.setPreference('seat', 'window');

  const expected = { seat: 'window', cinema: { city: 'San Jose', formats: ['IMAX', '70mm'] } };
  assert.deepEqual(await memory.preferences(), expected);
  assert.deepEqual(await openUserMemory({ dataDir: dir, chatId: 5 }).preferences(), expected);
});

test('a note counts its revisions, and writing the same content again is not a new one', async (t) => {
  const dir = dataDir(t);
  let clock = 1000;
  const memory = openUserMemory({ dataDir: dir, chatId: 5, now: () => clock });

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

  assert.deepEqual(await openUserMemory({ dataDir: dir, chatId: 5 }).readNote('sites/cleartrip'), second);
  assert.equal(await memory.readNote('sites/unknown'), undefined);
  await assert.rejects(memory.writeNote('  ', 'no path'));
});

test('searchNotes is a plain text match on path and content, newest first', async (t) => {
  let clock = 0;
  const memory = openUserMemory({ dataDir: dataDir(t), chatId: 5, now: () => ++clock });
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

test('forget removes a note or a preference, from the answers and from the disk', async (t) => {
  const dir = dataDir(t);
  const memory = openUserMemory({ dataDir: dir, chatId: 5 });
  await memory.writeNote('health', 'Allergic to peanuts.');
  await memory.writeNote('films', 'Likes IMAX.');
  await memory.setPreference('home-address', '12 Elm Street');
  await memory.setPreference('seat', 'aisle');
  assert.match(onDisk(dir), /peanuts/);
  assert.match(onDisk(dir), /Elm Street/);

  await memory.forget({ note: 'health' });
  await memory.forget({ preference: 'home-address' });
  await memory.forget({ note: 'never written' });

  assert.equal(await memory.readNote('health'), undefined);
  assert.deepEqual((await memory.searchNotes('')).map((note) => note.path), ['films']);
  assert.deepEqual(await memory.preferences(), { seat: 'aisle' });
  assert.doesNotMatch(onDisk(dir), /peanuts/);
  assert.doesNotMatch(onDisk(dir), /Elm Street/);
});

test('searchHistory finds what was said and done, with its session and place in it', async (t) => {
  const dir = dataDir(t);
  const memory = openUserMemory({ dataDir: dir, chatId: 5 });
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

  const reopened = openUserMemory({ dataDir: dir, chatId: 5 });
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
  assert.deepEqual(await openUserMemory({ dataDir: dir, chatId: 6 }).searchHistory('dune'), []);
});

test('two agents working for the same person do not overwrite each other', async (t) => {
  const dir = dataDir(t);
  const worker = openUserMemory({ dataDir: dir, chatId: 5 });
  const orchestrator = openUserMemory({ dataDir: dir, chatId: 5 });
  await Promise.all([
    worker.setPreference('seat', 'aisle'),
    orchestrator.writeNote('films', 'Likes IMAX.'),
    worker.setProfile({ name: 'Loki' }),
    orchestrator.setPreference('city', 'San Jose'),
  ]);

  const fresh = openUserMemory({ dataDir: dir, chatId: 5 });
  assert.deepEqual(await fresh.getProfile(), { chatId: 5, name: 'Loki' });
  assert.deepEqual(await fresh.preferences(), { seat: 'aisle', city: 'San Jose' });
  assert.equal((await fresh.readNote('films'))?.content, 'Likes IMAX.');
});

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
