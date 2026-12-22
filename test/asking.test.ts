// Asking when a request is vague: one round of questions before any work, then it runs with the
// answers; a clear request, or one the person's preferences answer, gets no question. Scripted models.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { findChrome } from '../src/browser/local.ts';
import { openUserMemory } from '../src/memory/userMemory.ts';
import { startService } from '../src/service.ts';
import { fakeKey } from './modelFake.ts';
import { botToken, CHAT, fakeTelegram, serve, until, type Json } from './serviceFakes.ts';

const skip = findChrome() ? false : 'Chrome not found: install Google Chrome or set BROWSY_CHROME';
const VAGUE = 'Get me tickets for Hexed.';
const CLEAR = 'Which films are on at the AMC Metreon in San Francisco tonight?';
const QUESTION = 'Which city: San Francisco or Oakland? How many seats: 1, 2 or more?';

/** An orchestrator that follows the asking rules it is given: it asks only when its instructions leave the city or seats open. */
async function fakeModels() {
  const runs: { first: string; asked: boolean; system: string }[] = [];
  const call = (name: string, args: Json): Json => ({ content: null, tool_calls: [{ id: `call_${Math.random().toString(36).slice(2)}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
  const say = (content: string): Json => ({ content });
  const api = await serve((url, body) => {
    if (!url.endsWith('/chat/completions')) return undefined;
    const messages = body.messages as Json[];
    const system = String(messages[0]?.content ?? '');
    const first = String(messages.find((m) => m.role === 'user')?.content ?? '');
    const turn = messages.filter((m) => m.role === 'assistant').length;
    const last = String(messages.findLast((m) => m.role === 'tool')?.content ?? '');
    const forced = body.tool_choice?.function?.name;
    let message: Json;
    if (forced === 'name_task') message = call('name_task', { title: 'Tickets' });
    else if (forced === 'split_tasks') message = call('split_tasks', { tasks: [/Request: "([^"]*)"/.exec(first)?.[1] ?? first] });
    else if (system.startsWith('You check the answer')) message = say('{"verdict":"pass","feedback":""}');
    else if (!system.startsWith('You are Browsy, the orchestrator')) message = say('ok');
    else {
      if (turn === 0) runs.push({ first, asked: false, system });
      const run = runs.findLast((r) => r.first === first)!;
      const rulesGiven = /ask the person first with ask_user/.test(system) && /at most three short questions/.test(system);
      const known = /- city: San Francisco/.test(system);
      if (first === VAGUE && rulesGiven && !known && turn === 0) {
        run.asked = true;
        message = call('ask_user', { question: QUESTION });
      } else if (first === VAGUE) message = say(known ? 'I assumed tonight. Two seats for Hexed in San Francisco: row N.' : `With your answer (${last}): two seats for Hexed in San Francisco: row N.`);
      else message = say('Dune and Hexed are on tonight.');
    }
    return { choices: [{ message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10 } };
  });
  return { ...api, runs };
}

async function service(t: { after(fn: () => Promise<void>): void }, preferences: Record<string, string> = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'browsy-asking-'));
  const user = openUserMemory({ dataDir, chatId: CHAT });
  await user.setProfile({ name: 'Sam' });
  for (const [key, value] of Object.entries(preferences)) await user.setPreference(key, value);
  const telegram = await fakeTelegram();
  const models = await fakeModels();
  const running = await startService(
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
    await running.stop();
    await Promise.all([telegram.close(), models.close()]);
    rmSync(dataDir, { recursive: true, force: true });
  });
  return { telegram, models, store: running.store };
}

test('a vague request gets one round of questions, then runs with the answers; a clear one gets none', { skip }, async (t) => {
  const { telegram, models } = await service(t);
  const index = (pattern: RegExp) => telegram.sent.findIndex((text) => pattern.test(text));

  telegram.say(VAGUE);
  await until(() => index(/Which city: San Francisco or Oakland\?/) >= 0, 'the questions');
  assert.equal(telegram.sent.filter((s) => s.includes('Which city')).length, 1, 'one round, one message');
  telegram.say('San Francisco, 2', 901 + index(/Which city/));
  await until(() => index(/two seats for Hexed/) >= 0, 'the answer');
  assert.match(telegram.sent[index(/two seats for Hexed/)]!, /With your answer \(.*San Francisco, 2/);
  assert.equal(models.runs.find((r) => r.first === VAGUE)?.asked, true);

  telegram.say(CLEAR);
  await until(() => index(/Dune and Hexed are on tonight\./) >= 0, 'the clear answer');
  assert.equal(models.runs.find((r) => r.first === CLEAR)?.asked, false);
  assert.equal(telegram.sent.filter((s) => s.includes('Which city')).length, 1, 'no question for a clear request');
});

test('a request the person\'s preferences already answer gets no question, and the assumption is stated', { skip }, async (t) => {
  const { telegram, models } = await service(t, { city: 'San Francisco', seats: '2' });
  telegram.say(VAGUE);
  await until(() => telegram.sent.some((s) => /Two seats for Hexed/.test(s)), 'the answer');
  const run = models.runs.find((r) => r.first === VAGUE);
  assert.equal(run?.asked, false);
  assert.match(run?.system ?? '', /The person is called Sam\.[^]*- city: San Francisco/);
  assert.ok(telegram.sent.some((s) => s.startsWith('I assumed tonight.')));
  assert.ok(!telegram.sent.some((s) => s.includes('Which city')));
});
