// A new task knows its chat: a "resume" after a stop starts from what the stopped task found, and a
// reply to a finished task is a follow-up that carries its request and answer. Scripted models, a test chat.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { findChrome } from '../src/browser/local.ts';
import { startService } from '../src/service.ts';
import { pastTasksTool } from '../src/memory/chatRecord.ts';
import { openStore } from '../src/store.ts';
import type { TaskId } from '../src/contracts.ts';
import { fakeKey } from './modelFake.ts';
import { botToken, CHAT, fakeTelegram, serve, until, type Json } from './serviceFakes.ts';

const skip = findChrome() ? false : 'Chrome not found: install Google Chrome or set BROWSY_CHROME';
const SEATS = 'Find two seats for Hexed at the Metreon tonight.';
const SEATS_TASK = 'Read the free seats for Hexed at the Metreon tonight.';
const FOUND = 'At 7:30 PM row N seats 5 to 8 are free.';
const FILMS = 'Which two films are on at the Metreon tonight?';
const FILMS_ANSWER = 'Dune and Hexed are on tonight.';

async function fakeModels() {
  const orchestrators: { system: string; first: string; tools: string[] }[] = [];
  const call = (name: string, args: Json): Json => ({ content: null, tool_calls: [{ id: `call_${Math.random().toString(36).slice(2)}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
  const say = (content: string): Json => ({ content });
  const play = (body: Json): Json => {
    const messages = body.messages as Json[];
    const system = String(messages[0]?.content ?? '');
    const first = String(messages.find((m) => m.role === 'user')?.content ?? '');
    const turn = messages.filter((m) => m.role === 'assistant').length;
    const forced = body.tool_choice?.function?.name;
    if (forced === 'name_task') return call('name_task', { title: first.includes('Hexed') ? 'Hexed seats' : 'Films tonight' });
    if (forced === 'split_tasks') return call('split_tasks', { tasks: [/Request: "([^"]*)"/.exec(first)?.[1] ?? first] });
    if (system.startsWith('You check the answer')) return say('{"verdict":"pass","feedback":""}');
    if (first === SEATS_TASK) return say(FOUND);
    if (!system.startsWith('You are Browsy, the orchestrator')) return say('ok');
    if (turn === 0) orchestrators.push({ system, first, tools: ((body.tools ?? []) as Json[]).map((t) => t.function.name) });
    if (first === SEATS) {
      if (turn === 0) return call('team', { action: 'start', agent: 'worker', name: 'seats', task: SEATS_TASK });
      if (turn === 1) return call('team', { action: 'wait' });
      return call('ask_user', { question: 'Shall I book them?' });
    }
    if (first === FILMS) return say(FILMS_ANSWER);
    // A resume or a follow-up: answers from what the chat record gave it.
    if (first === 'resume') return say(system.includes(FOUND) ? `Picking up: ${FOUND}` : 'I do not know what you mean.');
    return say(system.includes(FILMS_ANSWER) ? 'The second one is Hexed.' : 'I do not know what you mean.');
  };
  const api = await serve((url, body) => {
    if (!url.endsWith('/chat/completions')) return undefined;
    const message = play(body);
    return { choices: [{ message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10 } };
  });
  return { ...api, orchestrators };
}

test('a stop then "resume" starts from what was found; a reply to a finished task is a follow-up with its answer', { skip }, async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'browsy-chatmemory-'));
  const telegram = await fakeTelegram();
  const models = await fakeModels();
  const service = await startService(
    {
      TELEGRAM_BOT_TOKEN: botToken(),
      BROWSY_TELEGRAM_BASE_URL: telegram.base,
      TELEGRAM_ALLOWED_CHAT_IDS: String(CHAT),
      OPENAI_API_KEY: fakeKey(),
      OPENAI_BASE_URL: models.base,
      BROWSY_LEAD_MODEL: 'openai:gpt-5.5',
      BROWSY_JUDGE_MODEL: 'openai:gpt-5.5',
      BROWSY_BROWSER: 'local',
      BROWSY_DATA_DIR: dataDir,
      BROWSY_PANEL_PORT: '0',
    },
    () => {},
  );
  t.after(async () => {
    await service.stop();
    await Promise.all([telegram.close(), models.close()]);
    rmSync(dataDir, { recursive: true, force: true });
  });
  const sentWith = (pattern: RegExp) => telegram.sent.findIndex((text) => pattern.test(text));

  // A task (asked for the person's name first), its worker's finding, a question, then a stop.
  telegram.say(SEATS);
  await until(() => telegram.sent.length === 1, 'the name question');
  telegram.say("I'm Sam");
  await until(() => sentWith(/Shall I book them\?/) >= 0, 'the question');
  telegram.say('/stop');
  await until(() => sentWith(/^Stopped\.$/m) >= 0, 'the stop');

  telegram.say('resume');
  await until(() => sentWith(/Picking up:/) >= 0 || sentWith(/I do not know/) >= 0, 'the resumed answer');
  const resumed = models.orchestrators.find((o) => o.first === 'resume');
  assert.ok(resumed, 'the resume ran as its own task');
  assert.ok(resumed.system.includes(FOUND), 'its instructions hold what the stopped task found');
  assert.ok(resumed.system.includes(SEATS), "and the stopped task's request");
  assert.match(resumed.system, /stopped; last step/);
  assert.ok(resumed.tools.includes('past_tasks'), 'it can read further back');
  assert.ok(sentWith(/Picking up: At 7:30 PM row N/) >= 0);

  // A task that finishes, then a reply to its answer.
  telegram.say(FILMS);
  await until(() => sentWith(new RegExp(FILMS_ANSWER)) >= 0, 'the films answer');
  const answerId = 901 + sentWith(new RegExp(FILMS_ANSWER));
  telegram.say('what about the second one?', answerId);
  await until(() => sentWith(/The second one is Hexed\./) >= 0 || sentWith(/I do not know/) >= 0, 'the follow-up');

  const followUp = models.orchestrators.find((o) => o.first === 'what about the second one?');
  assert.ok(followUp?.system.includes(FILMS_ANSWER), "the follow-up's instructions hold the finished task's answer");
  assert.match(followUp?.system ?? '', /\(this message follows it\): "Which two films/);
  assert.equal(sentWith(/finished, so I did not pass that on/), -1);
  assert.ok(sentWith(/The second one is Hexed\./) >= 0);

  // What the record adds to an orchestrator's instructions, for the report.
  const base = models.orchestrators.find((o) => o.first === SEATS)!.system.length;
  t.diagnostic(`chat record adds ${followUp!.system.length - base} characters (about ${Math.round((followUp!.system.length - base) / 4)} tokens) after two tasks`);
});

test('past_tasks reads a task of this chat in full and searches its history; another chat\'s task is not found', async () => {
  const store = openStore({ defaults: { lead: { endpoint: 'a', model: 'm' }, judge: { endpoint: 'a', model: 'm' } } });
  const mine = { kind: 'telegram' as const, chatId: 7 };
  store.append({ type: 'task.created', taskId: 'k1' as TaskId, title: 'Kettles', request: 'find a kettle', channel: mine, model: { endpoint: 'a', model: 'm' } });
  store.append({ type: 'step.tool', taskId: 'k1' as TaskId, step: 1, agent: '/kettles', tool: 'team', args: { action: 'wait' }, ok: true, output: 'kettle-finder: the blue kettle is $20 at shop.test' });
  store.append({ type: 'task.done', taskId: 'k1' as TaskId, answer: 'The blue kettle, $20.' });
  store.append({ type: 'task.created', taskId: 'o1' as TaskId, title: 'Other', request: 'not yours', channel: { kind: 'telegram', chatId: 8 }, model: { endpoint: 'a', model: 'm' } });
  const queries: string[] = [];
  const tool = pastTasksTool({ store, chatId: 7, searchHistory: async (q) => (queries.push(q), [{ session: 's' as never, item: 0, snippet: 'blue kettle at shop.test' }]) });
  const ctx = { level: 'orchestrator' } as never;
  const read = await tool.run({ action: 'read', task: 'k1' }, ctx);
  assert.equal(read.kind, 'ok');
  assert.match(read.kind === 'ok' ? read.output : '', /find a kettle[^]*answer: The blue kettle, \$20\.[^]*Workers' report 1: kettle-finder: the blue kettle is \$20/);
  assert.equal((await tool.run({ action: 'read', task: 'o1' }, ctx)).kind, 'error');
  const found = await tool.run({ action: 'search', query: 'kettle' }, ctx);
  assert.deepEqual(queries, ['kettle']);
  assert.match(found.kind === 'ok' ? found.output : '', /blue kettle at shop\.test/);
  assert.equal(tool.check({ action: 'read' }, ctx).ok, false);
  assert.deepEqual(tool.levels, ['orchestrator']);
  assert.equal(tool.needsYes, false, 'it only reads: no path to a stop for paying or a password');
});
