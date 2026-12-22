// Recall by meaning, against OpenAI's real text-embedding-3-large and a throwaway Postgres database.
// The texts are made up for the test; no real history is sent. Needs BROWSY_TEST_DATABASE_URL (in .env)
// and an OpenAI key: OPENAI_API_KEY, else the one in the live env file. The key is never printed.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { DIMENSIONS, EMBEDDING_TABLES, meaningOf, openAiEmbedder, outbound, startEmbedding, type Embedder } from '../src/memory/embeddings.ts';
import { openPgUserMemory, USER_TABLES } from '../src/memory/userMemory.ts';
import { openPostgres, type Postgres } from '../src/postgres.ts';
import type { SessionId } from '../src/contracts.ts';

if (existsSync('.env')) process.loadEnvFile('.env');
const LIVE_ENV = '/home/admin/browsy-live/browsy.env';
const keyFromLive = (): string | undefined => {
  try {
    // As the service reads it: a # starts a comment.
    return /^OPENAI_API_KEY=([^\s#]+)/m.exec(readFileSync(LIVE_ENV, 'utf8'))?.[1];
  } catch {
    return undefined;
  }
};
const apiKey = process.env.OPENAI_API_KEY_FOR_TESTS ?? keyFromLive();
const testDb = process.env.BROWSY_TEST_DATABASE_URL;
const skip = !testDb ? 'set BROWSY_TEST_DATABASE_URL' : !apiKey ? 'no OpenAI key for the real embedder' : false;

async function setup(t: { after(fn: () => Promise<void>): void }) {
  const db = await openPostgres(testDb!);
  await db.query(USER_TABLES);
  await db.query(EMBEDDING_TABLES);
  const base = 2_000_000_000 + Math.floor(Math.random() * 1_000_000) * 10;
  t.after(async () => {
    await db.query('delete from browsy_note_embeddings where chat_id between $1 and $2', [base, base + 9]);
    await db.query('delete from browsy_history where chat_id between $1 and $2', [base, base + 9]);
    await db.query('delete from browsy_users where chat_id between $1 and $2', [base, base + 9]);
    await db.close();
  });
  return { db, a: base + 1, b: base + 2 };
}

/** Rounds until nothing is left, embedding history from the start (as the backfill does). */
async function embedAll(db: Postgres, embedder: Embedder) {
  await db.query("insert into browsy_embed_state (key, value) values ('history_floor', 0) on conflict (key) do update set value = 0");
  const job = startEmbedding({ db, embedder, plain: (s) => s, everyMs: 3_600_000, log: () => {} });
  while ((await job.round()) > 0);
  job.stop();
}

test('the real embedder returns 3072 numbers for each text, and notes are found by meaning first', { skip }, async (t) => {
  const embedder = openAiEmbedder({ apiKey: apiKey! });
  const [one, two] = await embedder.embed(['aisle seat near the exit', 'cheap flights to Goa']);
  assert.equal(one?.length, DIMENSIONS);
  assert.equal(two?.length, DIMENSIONS);

  const { db, a } = await setup(t);
  const meaning = meaningOf(db, embedder, a);
  const memory = openPgUserMemory({ db, chatId: a, meaning });
  await memory.writeNote('seats', 'Prefers an aisle seat near the exit, never the front rows.');
  await memory.writeNote('food', 'Vegetarian; no peanuts.');
  await memory.writeNote('travel', 'Flies from San Francisco, likes morning flights.');
  await embedAll(db, embedder);

  const found = await memory.searchNotes('where do I like to sit at the cinema');
  assert.equal(found[0]?.path, 'seats', `by meaning first, though no word matches: ${found.map((n) => n.path)}`);
  // The words still count: a word match is in the results too.
  assert.ok((await memory.searchNotes('peanuts')).some((n) => n.path === 'food'));
});

test("user A's query never returns user B's notes or history", { skip }, async (t) => {
  const embedder = openAiEmbedder({ apiKey: apiKey! });
  const { db, a, b } = await setup(t);
  const memA = openPgUserMemory({ db, chatId: a, meaning: meaningOf(db, embedder, a) });
  const memB = openPgUserMemory({ db, chatId: b, meaning: meaningOf(db, embedder, b) });
  await memB.writeNote('secret-plans', 'Surprise birthday dinner at the Italian place on Friday.');
  await memB.remember('sb' as SessionId, { kind: 'message', role: 'user', text: 'Book the Italian restaurant for the surprise birthday dinner', at: 1 });
  await memA.writeNote('films', 'Likes IMAX showings of science fiction films.');
  await memA.remember('sa' as SessionId, { kind: 'message', role: 'user', text: 'Find IMAX showtimes for Dune this weekend', at: 1 });
  await embedAll(db, embedder);

  for (const query of ['birthday dinner', 'Italian restaurant surprise', 'Friday plans']) {
    assert.ok(!(await memA.searchNotes(query)).some((n) => n.path === 'secret-plans'), `A's note search for "${query}" reached B`);
    assert.ok(!(await memA.searchHistory(query)).some((h) => h.session === 'sb'), `A's history search for "${query}" reached B`);
  }
  assert.ok((await memB.searchNotes('birthday dinner')).some((n) => n.path === 'secret-plans'), 'B still finds it');
  assert.equal((await memA.searchHistory('science fiction at the big screen'))[0]?.session, 'sa', 'A finds its own history by meaning');
});

test('when the embedding call fails, search falls back to matching words', { skip: testDb ? false : 'set BROWSY_TEST_DATABASE_URL' }, async (t) => {
  const { db, a } = await setup(t);
  const broken: Embedder = { embed: async () => Promise.reject(new Error('provider down')) };
  const memory = openPgUserMemory({ db, chatId: a, meaning: meaningOf(db, broken, a) });
  await memory.writeNote('seats', 'Prefers an aisle seat.');
  await memory.remember('s1' as SessionId, { kind: 'message', role: 'user', text: 'aisle seat please', at: 1 });
  assert.deepEqual((await memory.searchNotes('aisle')).map((n) => n.path), ['seats']);
  assert.equal((await memory.searchHistory('aisle seat')).length, 1);
});

test('nothing sent to the embedding provider holds a key, a token, a password or a Notte link', async () => {
  const sent: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { input: string[] };
    sent.push(...body.input);
    return new Response(JSON.stringify({ data: body.input.map((_, index) => ({ index, embedding: Array(DIMENSIONS).fill(0) })) }));
  }) as typeof fetch;
  const fakeKey = ['sk', 'proj', 'x'.repeat(40)].join('-');
  const texts = [
    `my key is ${fakeKey}`,
    `Authorization: Bearer ${'t'.repeat(32)}`,
    'password=hunter2hunter2',
    'watch it at https://console.notte.cc/static/viewer?ws=wss://us-prod.notte.cc/sessions/abc/debug',
  ];
  try {
    await openAiEmbedder({ apiKey: 'test-only' }).embed(texts);
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(sent.length, 4);
  for (const text of sent) {
    assert.ok(!text.includes(fakeKey) && !text.includes('t'.repeat(32)) && !text.includes('hunter2hunter2') && !/notte\.cc\/static\/viewer/.test(text), `sent unscrubbed: ${text.slice(0, 60)}`);
  }
  assert.equal(outbound(texts[0]!), sent[0]);
});
