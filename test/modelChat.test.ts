import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { anthropicEndpoint } from '../src/models/anthropic.ts';
import { ChatModel } from '../src/models/chatModel.ts';
import { openaiEndpoint } from '../src/models/openai.ts';
import { agent, bare, called, fakeKey, fakeProvider, person, result, tool } from './modelFake.ts';

let fake: Awaited<ReturnType<typeof fakeProvider>>;
before(async () => {
  fake = await fakeProvider();
});
after(() => fake.close());

const chat = (extra: Partial<ConstructorParameters<typeof ChatModel>[0]> = {}): ChatModel =>
  new ChatModel({
    endpoint: openaiEndpoint({ name: 'local', baseUrl: `${fake.base}/v1`, apiKey: fakeKey(), contextTokens: 32_000 }),
    model: 'qwen-test',
    price: { input: 1, output: 2, cached: 0.5 },
    ...extra,
  });
const click = tool('click', 'browser', { ref: { type: 'string' } });
const remember = tool('remember', 'you');

test('chat: every tool goes out as a plain function tool, browser tools included', async () => {
  fake.reply({ choices: [{ message: { content: 'hello' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
  const model = chat();
  await model.complete({ instructions: 'Be brief.', items: [person('hi')], tools: [click, remember] });

  const body = fake.seen[0]?.body;
  assert.equal(fake.seen[0]?.url, '/v1/chat/completions');
  assert.equal(body.model, 'qwen-test');
  assert.deepEqual(body.tools, [
    { type: 'function', function: { name: 'click', description: 'The click tool.', parameters: click.inputs } },
    { type: 'function', function: { name: 'remember', description: 'The remember tool.', parameters: remember.inputs } },
  ]);
  assert.deepEqual(body.tools, model.present([click, remember]), 'present() is the form the request carries');
  assert.equal(body.max_completion_tokens, undefined, 'no output limit is set');
});

test('chat: items become messages, with each result after its call and a late message after the results', async () => {
  fake.reply({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] });
  await chat().complete({
    instructions: 'Be brief.',
    items: [
      person('Open the cart'),
      agent('Clicking both.'),
      called('c1', 'click', { ref: 'e1' }),
      called('c2', 'click', { ref: 'e2' }),
      result('c1', { kind: 'ok', output: 'Clicked.', changed: 'A menu opened.' }),
      person('hurry'),
      result('c2', { kind: 'error', errorClass: 'stale', message: 'e2 is gone' }),
    ],
    tools: [click],
  });

  assert.deepEqual(fake.seen[0]?.body.messages, [
    { role: 'system', content: 'Be brief.' },
    { role: 'user', content: 'Open the cart' },
    {
      role: 'assistant',
      content: 'Clicking both.',
      tool_calls: [
        { id: 'c1', type: 'function', function: { name: 'click', arguments: '{"ref":"e1"}' } },
        { id: 'c2', type: 'function', function: { name: 'click', arguments: '{"ref":"e2"}' } },
      ],
    },
    { role: 'tool', tool_call_id: 'c1', content: 'Clicked.\n\nA menu opened.' },
    { role: 'tool', tool_call_id: 'c2', content: 'Error: stale: e2 is gone' },
    { role: 'user', content: 'hurry' },
  ]);
});

test('chat: a reply becomes a message and tool calls, with usage priced', async () => {
  fake.reply({
    choices: [
      {
        message: { content: 'Looking.', tool_calls: [{ id: 'call_a', type: 'function', function: { name: 'click', arguments: '{"ref":"e9"}' } }] },
        finish_reason: 'tool_calls',
      },
    ],
    usage: { prompt_tokens: 1000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 400 } },
  });
  const seenUsage: unknown[] = [];
  const reply = await chat({ onUsage: (usage) => seenUsage.push(usage) }).complete({ instructions: '', items: [person('go')], tools: [click] });

  assert.deepEqual(bare(reply.items), [
    { kind: 'message', role: 'assistant', text: 'Looking.' },
    { kind: 'tool_call', id: 'call_a', name: 'click', args: { ref: 'e9' } },
  ]);
  assert.equal(reply.stop, 'tool');
  assert.equal(reply.usage.input, 1000);
  assert.equal(reply.usage.output, 100);
  assert.equal(reply.usage.cached, 400);
  // 600 fresh at $1, 400 cached at $0.50, 100 out at $2, per million.
  assert.ok(Math.abs(reply.usage.costUsd - 0.001) < 1e-12);
  assert.ok(reply.usage.ms >= 0);
  assert.deepEqual(seenUsage, [reply.usage]);
});

test('chat: an output shape is asked for in the instructions', async () => {
  fake.reply({ choices: [{ message: { content: '{"n":1}' }, finish_reason: 'stop' }] });
  const schema = { type: 'object', properties: { n: { type: 'number' } } };
  await chat().complete({ instructions: 'Count.', items: [person('go')], tools: [], output: schema });
  const system: string = fake.seen[0]?.body.messages[0].content;
  assert.ok(system.startsWith('Count.'));
  assert.ok(system.includes(JSON.stringify(schema)));
});

test('chat: runs over the Anthropic endpoint too, with tools in that endpoint\'s plain form', async () => {
  fake.reply({ content: [{ type: 'text', text: 'hi' }], stop_reason: 'end_turn', usage: { input_tokens: 5, output_tokens: 1 } });
  const model = new ChatModel({ endpoint: anthropicEndpoint({ name: 'a', baseUrl: fake.base, apiKey: fakeKey() }), model: 'claude-haiku-5-5' });
  const reply = await model.complete({ instructions: 's', items: [person('hi')], tools: [click] });
  assert.deepEqual(fake.seen[0]?.body.tools, model.present([click]));
  assert.deepEqual(fake.seen[0]?.body.tools, [{ name: 'click', description: 'The click tool.', input_schema: click.inputs }]);
  assert.deepEqual(bare(reply.items), [{ kind: 'message', role: 'assistant', text: 'hi' }]);
  assert.deepEqual(model.price, { input: 0.1, output: 0.5, cached: 0.01, written: 0.125 }, 'a listed model needs no price');
});

test('chat: a model without a known price is refused when created', () => {
  assert.throws(() => chat({ price: undefined, model: 'mystery-1' }), /No list price is known for model "mystery-1"/);
});

test('chat: kind, context size and what it supports', () => {
  const model = chat();
  assert.equal(model.kind, 'chat');
  assert.equal(model.name, 'qwen-test');
  assert.equal(model.contextTokens, 32_000);
  assert.deepEqual(model.supports, { steering: true, answerLaterTools: false, ownBrowserTools: false });
});
