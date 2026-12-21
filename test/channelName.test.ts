import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { askName, decideName, NAME_QUESTION, parseName } from '../src/channels/nameQuestion.ts';
import { openUserMemory } from '../src/memory/userMemory.ts';
import type { Inbound } from '../src/contracts.ts';

const CHAT = 5;
let nextMessageId = 1;
const message = (text: string, extra: Partial<Inbound> = {}): Inbound => ({
  channel: { kind: 'telegram', chatId: CHAT },
  messageId: nextMessageId++,
  text,
  ...extra,
});

function dataDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'browsy-name-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** What the gateway does per message: a fresh handle on the person's memory, then the name question. */
const ask = (dir: string, inbound: Inbound) => askName(openUserMemory({ dataDir: dir, chatId: CHAT }), inbound);

test('a new person is asked their name first, and their request runs once they answer', async (t) => {
  const dir = dataDir(t);
  const request = message('find Dune showings in San Jose');

  assert.deepEqual(await ask(dir, request), { reply: NAME_QUESTION, handle: [] });
  assert.deepEqual(await ask(dir, message("I'm Loki.")), { reply: 'Nice to meet you, Loki.', handle: [request] });
  assert.deepEqual(await openUserMemory({ dataDir: dir, chatId: CHAT }).getProfile(), { chatId: CHAT, name: 'Loki', callMe: 'Loki' });

  const later = message('and Oppenheimer too');
  assert.deepEqual(await ask(dir, later), { handle: [later] });
});

test('a person whose name is known is never asked', async (t) => {
  const dir = dataDir(t);
  await openUserMemory({ dataDir: dir, chatId: CHAT }).setProfile({ name: 'Loki' });
  const request = message('find a laptop');
  assert.deepEqual(await ask(dir, request), { handle: [request] });
});

test('/start is answered at once and the question rides along; the next message is the name', async (t) => {
  const dir = dataDir(t);
  const start = message('/start');
  assert.deepEqual(await ask(dir, start), { reply: NAME_QUESTION, handle: [start] });

  const tasks = message('/tasks');
  assert.deepEqual(await ask(dir, tasks), { handle: [tasks] }, 'a command is not an answer and does not close the question');

  assert.deepEqual(await ask(dir, message('Mary Ann')), { reply: 'Nice to meet you, Mary Ann.', handle: [] });
  assert.equal((await openUserMemory({ dataDir: dir, chatId: CHAT }).getProfile()).name, 'Mary Ann');
});

test('an answer that is another request drops the question and loses neither message', async (t) => {
  const dir = dataDir(t);
  const first = message('find Dune showings in San Jose');
  const second = message('actually make that the 3pm IMAX showing tomorrow');
  await ask(dir, first);

  assert.deepEqual(await ask(dir, second), { handle: [first, second] });
  assert.equal((await openUserMemory({ dataDir: dir, chatId: CHAT }).getProfile()).name, undefined);

  const third = message('Loki');
  assert.deepEqual(await ask(dir, third), { handle: [third] }, 'the question is asked once, so a later short message is not taken for a name');
});

test('a person can decline to give a name, and their request still runs', async (t) => {
  const dir = dataDir(t);
  const request = message('find a laptop');
  await ask(dir, request);
  assert.deepEqual(await ask(dir, message('skip')), { reply: 'No problem.', handle: [request] });
  const next = message('under $500');
  assert.deepEqual(await ask(dir, next), { handle: [next] });
});

test('a file sent in answer is passed on as work, not read as a name', async (t) => {
  const dir = dataDir(t);
  await ask(dir, message('/start'));
  const upload = message('Resume', { file: { name: 'cv.pdf', mime: 'application/pdf', bytes: 10, path: '/data/files/5/2-cv.pdf' } });
  assert.deepEqual(await ask(dir, upload), { handle: [upload] });
});

test('a name the agent learns some other way closes the question', async (t) => {
  const dir = dataDir(t);
  await ask(dir, message('/start'));
  await openUserMemory({ dataDir: dir, chatId: CHAT }).setProfile({ name: 'Loki' });
  const request = message('Find flights');
  assert.deepEqual(await ask(dir, request), { handle: [request] });
});

test('decideName changes nothing itself: the same state and message give the same decision', () => {
  const request = message('find a laptop');
  const state = { kind: 'unasked' } as const;
  assert.deepEqual(decideName(state, request), { reply: NAME_QUESTION, handle: [], then: { kind: 'asked', held: request } });
  assert.deepEqual(decideName(state, request), decideName(state, request));
  assert.deepEqual(state, { kind: 'unasked' });
});

test('parseName reads the name out of the usual ways of saying it', () => {
  const names: [string, string | undefined][] = [
    ['Loki', 'Loki'],
    ['  loki!  ', 'loki'],
    ["I'm Loki.", 'Loki'],
    ['call me Mary Ann', 'Mary Ann'],
    ['Hi, my name is Jean-Luc', 'Jean-Luc'],
    ["It's O'Brien", "O'Brien"],
    ['José María', 'José María'],
    ['லோகி', 'லோகி'],
    ['you can call me Dr. Ada King Lovelace', 'Dr. Ada King Lovelace'],
    ['find me flights to Paris tomorrow', undefined],
    ['https://example.com', undefined],
    ['42', undefined],
    ['no thanks', undefined],
    ['', undefined],
    ['x'.repeat(41), undefined],
  ];
  for (const [said, name] of names) assert.equal(parseName(said), name, `"${said}"`);
});

test('a name that is later cleared starts the question over, without replaying an old request', async (t) => {
  const dir = dataDir(t);
  const first = message('find Dune showings in San Jose');
  await ask(dir, first);
  assert.deepEqual((await ask(dir, message('Loki'))).handle, [first]);
  await openUserMemory({ dataDir: dir, chatId: CHAT }).setProfile({ name: undefined, callMe: undefined });

  const second = message('book the 3pm IMAX showing for two people');
  assert.deepEqual(await ask(dir, second), { reply: NAME_QUESTION, handle: [] });
  assert.deepEqual(await ask(dir, message('Ada')), { reply: 'Nice to meet you, Ada.', handle: [second] });
});
