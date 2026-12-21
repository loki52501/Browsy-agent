import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Item } from '../src/contracts.ts';
import { ChatModel } from '../src/models/chatModel.ts';
import { ClaudeModel } from '../src/models/claudeModel.ts';
import { openaiEndpoint } from '../src/models/openai.ts';
import { OpenAIModel } from '../src/models/openaiModel.ts';
import { agent, bare, called, fakeKey, fakeProvider, person, result, tool } from './modelFake.ts';

let fake: Awaited<ReturnType<typeof fakeProvider>>;
before(async () => {
  fake = await fakeProvider();
});
after(() => fake.close());

const chat = (keepRecent: number, onUsage?: (usage: unknown) => void): ChatModel =>
  new ChatModel({
    endpoint: openaiEndpoint({ name: 'local', baseUrl: fake.base, apiKey: fakeKey() }),
    model: 'qwen-test',
    price: { input: 1, output: 1 },
    keepRecent,
    onUsage,
  });
const chatSays = (text: string) => ({ choices: [{ message: { content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 10 } });

/** Three rounds of work: a request, then two calls with results each time. */
const history: Item[] = [
  person('Find the cheapest Dune ticket'),
  agent('Looking.'),
  called('c1', 'navigate', { url: 'https://films.example' }),
  result('c1', 'Opened the films page.'),
  called('c2', 'click', { ref: 'e4' }),
  result('c2', { kind: 'error', errorClass: 'stale', message: 'e4 is gone' }),
  person('Only evening shows'),
  called('c3', 'click', { ref: 'e9' }),
  called('c4', 'click', { ref: 'e10' }),
  result('c3', 'The 7pm show costs 12.'),
  result('c4', 'The 9pm show costs 10.'),
];

test('compact: older items become one summary written by the model itself, and the newest stay as they are', async () => {
  fake.reply(chatSays('Asked for the cheapest Dune ticket, evening only. The films page is open.'));
  const usage: unknown[] = [];
  const compacted = await chat(4, (u) => usage.push(u)).compact(history);

  assert.deepEqual(bare(compacted), [
    { kind: 'summary', text: 'Asked for the cheapest Dune ticket, evening only. The films page is open.', replaces: 7 },
    ...bare(history.slice(7)),
  ]);
  const { body } = fake.seen[0]!;
  assert.equal(body.model, 'qwen-test', 'the summary comes from the same model');
  assert.equal(body.tools, undefined);
  const transcript: string = body.messages[1].content;
  for (const kept of ['Find the cheapest Dune ticket', 'navigate {"url":"https://films.example"}', 'Opened the films page.', 'stale: e4 is gone', 'Only evening shows']) {
    assert.ok(transcript.includes(kept), `the summarizer is shown "${kept}"`);
  }
  assert.ok(!transcript.includes('The 9pm show costs 10.'), 'kept items are not summarized');
  assert.equal(usage.length, 1, 'the summary request is reported as usage');
});

test('compact: the kept part never starts inside a reply or at a result without its call', async () => {
  fake.reply(chatSays('Summary.'));
  // Keeping 2 would start at result c3, and keeping 3 at call c4 in the middle of a reply: the cut moves back to call c3.
  const compacted = await chat(2).compact(history);
  assert.deepEqual(bare(compacted.slice(1)), bare(history.slice(7)));

  fake.reply(chatSays('Summary.'));
  const one = await chat(1).compact(history);
  assert.deepEqual(bare(one.slice(1)), bare(history.slice(7)), 'the second of two results is no place to start either');

  fake.reply(chatSays('Summary.'));
  const again = await chat(5).compact(history);
  assert.deepEqual(bare(again.slice(1)), bare(history.slice(6)), 'a person\'s message is a fine place to start');
});

test('compact: with nothing older than the kept part, the items come back untouched and no request is made', async () => {
  fake.reply();
  assert.equal(await chat(50).compact(history), history);
  const single = [person('hi')];
  assert.equal(await chat(4).compact(single), single);
  assert.equal(fake.seen.length, 0);
});

test('compact: an earlier summary is folded into the new one, and an empty summary is an error', async () => {
  fake.reply(chatSays('Newer summary.'));
  const withSummary: Item[] = [{ kind: 'summary', text: 'Older summary.', replaces: 9, at: 0 }, ...history];
  const compacted = await chat(4).compact(withSummary);
  assert.equal(compacted.filter((item) => item.kind === 'summary').length, 1);
  assert.ok(fake.seen[0]?.body.messages[1].content.includes('Earlier summary: Older summary.'));

  fake.reply(chatSays(''));
  await assert.rejects(chat(4).compact(history), /summary for compaction came back empty/);
});

test('compact: a summary reaches every kind of model as the opening user message', async () => {
  const items: Item[] = [{ kind: 'summary', text: 'The films page is open.', replaces: 7, at: 0 }, person('go on')];
  fake.reply(chatSays('ok'));
  await chat(4).complete({ instructions: 's', items, tools: [] });
  assert.deepEqual(fake.seen[0]?.body.messages.slice(1), [
    { role: 'user', content: 'Summary of the work so far:\nThe films page is open.' },
    { role: 'user', content: 'go on' },
  ]);

  fake.reply({ status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1 } });
  await new OpenAIModel({ apiKey: fakeKey(), baseUrl: fake.base, model: 'gpt-5.5' }).complete({ instructions: 's', items, tools: [] });
  assert.deepEqual(fake.seen[0]?.body.input[0], { role: 'user', content: 'Summary of the work so far:\nThe films page is open.' });
});

test('compact: Claude replies that are kept lose their thinking, since the summary changes what came before them', async () => {
  const model = new ClaudeModel({ apiKey: fakeKey(), baseUrl: fake.base, model: 'claude-opus-5-5', keepRecent: 3 });
  const click = tool('click');
  const content = [
    { type: 'thinking', thinking: '', signature: 'sig-1' },
    { type: 'tool_use', id: 'tu_1', name: 'left_click', toolset_name: 'browser', input: { target: { type: 'ref', ref: 'e9' } } },
  ];
  fake.reply({ content, stop_reason: 'tool_use', usage: { input_tokens: 1, output_tokens: 1 } });
  const start: Item[] = [person('Find Dune'), agent('Looking.'), person('Evening only')];
  const reply = await model.complete({ instructions: '', items: start, tools: [click] });
  const items: Item[] = [...start, ...reply.items, result('tu_1', 'Clicked.')];

  fake.reply({ content: [{ type: 'text', text: 'Asked for Dune, evening only.' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } });
  const compacted = await model.compact(items);
  assert.equal(compacted[0]?.kind, 'summary');
  assert.equal(compacted.length, 4, 'the summary, then the kept reply (sealed item and call) and its result');

  fake.reply({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } });
  await model.complete({ instructions: '', items: compacted, tools: [click] });
  assert.deepEqual(fake.seen[0]?.body.messages, [
    { role: 'user', content: [{ type: 'text', text: 'Summary of the work so far:\nAsked for Dune, evening only.' }] },
    { role: 'assistant', content: [content[1]] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', toolset_name: 'browser', content: [{ type: 'text', text: 'Clicked.' }] }] },
  ]);
});
