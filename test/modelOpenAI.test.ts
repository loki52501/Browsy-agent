import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Item } from '../src/contracts.ts';
import { OpenAIModel } from '../src/models/openaiModel.ts';
import { bare, called, fakeKey, fakeProvider, person, result, tool } from './modelFake.ts';

let fake: Awaited<ReturnType<typeof fakeProvider>>;
before(async () => {
  fake = await fakeProvider();
});
after(() => fake.close());

const openai = (extra: Partial<ConstructorParameters<typeof OpenAIModel>[0]> = {}): OpenAIModel =>
  new OpenAIModel({ apiKey: fakeKey(), baseUrl: `${fake.base}/v1`, model: 'gpt-5.5', ...extra });
const click = tool('click', 'browser', { ref: { type: 'string' } });
const remember = tool('remember', 'you');

const done = (text: string) => ({
  status: 'completed',
  output: [{ type: 'message', id: 'msg_9', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }],
  usage: { input_tokens: 10, output_tokens: 2 },
});
/** A reply with encrypted reasoning, a commentary message and two function calls. */
const toolReply = {
  status: 'completed',
  output: [
    { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'opaque-reasoning' },
    { type: 'message', id: 'msg_1', role: 'assistant', phase: 'commentary', status: 'completed', content: [{ type: 'output_text', text: 'Opening the cart.', annotations: [] }] },
    { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'click', arguments: '{"ref":"e1"}', status: 'completed' },
    { type: 'function_call', id: 'fc_2', call_id: 'call_2', name: 'remember', arguments: '', status: 'completed' },
  ],
  usage: { input_tokens: 2000, input_tokens_details: { cached_tokens: 1000 }, output_tokens: 500, output_tokens_details: { reasoning_tokens: 300 } },
};

test('openai: the request is a stateless Responses call with our tools as function tools', async () => {
  fake.reply(done('hi'));
  const model = openai();
  await model.complete({ instructions: 'Be brief.', items: [person('hi')], tools: [click, remember] });

  const { url, headers, body } = fake.seen[0]!;
  assert.equal(url, '/v1/responses');
  assert.equal(headers.authorization, `Bearer ${fakeKey()}`);
  assert.equal(body.model, 'gpt-5.5');
  assert.equal(body.instructions, 'Be brief.');
  assert.equal(body.store, false);
  assert.deepEqual(body.input, [{ role: 'user', content: 'hi' }]);
  assert.deepEqual(body.tools, [
    { type: 'function', name: 'click', description: 'The click tool.', parameters: click.inputs, strict: false },
    { type: 'function', name: 'remember', description: 'The remember tool.', parameters: remember.inputs, strict: false },
  ]);
  assert.deepEqual(body.tools, model.present([click, remember]), 'present() is the form the request carries');
  assert.equal(body.max_output_tokens, undefined, 'no output limit is set');
});

test('openai: a reply becomes a sealed reasoning item, a message and tool calls, with usage priced', async () => {
  fake.reply(toolReply);
  const reply = await openai().complete({ instructions: '', items: [person('Open the cart')], tools: [click, remember] });

  const [sealed, ...rest] = reply.items;
  assert.equal(sealed?.kind, 'reasoning');
  assert.equal(sealed?.kind === 'reasoning' && sealed.provider, 'openai');
  assert.deepEqual(bare(rest), [
    { kind: 'message', role: 'assistant', text: 'Opening the cart.' },
    { kind: 'tool_call', id: 'call_1', name: 'click', args: { ref: 'e1' } },
    { kind: 'tool_call', id: 'call_2', name: 'remember', args: {} },
  ]);
  assert.equal(reply.stop, 'tool');
  assert.equal(reply.usage.input, 2000);
  assert.equal(reply.usage.cached, 1000);
  assert.equal(reply.usage.output, 500);
  // gpt-5.5 list price: 1000 fresh at $5, 1000 cached at $0.50, 500 out at $30, per million.
  assert.ok(Math.abs(reply.usage.costUsd - 0.0205) < 1e-12);
});

test('openai: the next request sends the reply back exactly as it came, then one output per call', async () => {
  fake.reply(toolReply, done('Done.'));
  const model = openai();
  const first: Item[] = [person('Open the cart')];
  const reply = await model.complete({ instructions: '', items: first, tools: [click, remember] });
  const next: Item[] = [
    ...first,
    ...reply.items,
    result('call_1', 'Clicked.'),
    result('call_2', { kind: 'error', errorClass: 'bad_args', message: 'a note is required' }),
    person('hurry'),
  ];
  const last = await model.complete({ instructions: '', items: next, tools: [click, remember] });

  assert.deepEqual(fake.seen[1]?.body.input, [
    { role: 'user', content: 'Open the cart' },
    ...toolReply.output,
    { type: 'function_call_output', call_id: 'call_1', output: 'Clicked.' },
    { type: 'function_call_output', call_id: 'call_2', output: 'Error: bad_args: a note is required' },
    { role: 'user', content: 'hurry' },
  ]);
  assert.equal(last.stop, 'end');
  assert.deepEqual(bare(last.items.slice(1)), [{ kind: 'message', role: 'assistant', text: 'Done.' }]);
});

test('openai: items that another model wrote go out as plain messages and function calls', async () => {
  fake.reply(done('ok'));
  const foreign: Item[] = [
    person('Open the cart'),
    { kind: 'reasoning', provider: 'anthropic', sealed: { reply: [{ type: 'thinking', thinking: '', signature: 'sig' }] }, at: 0 },
    { kind: 'message', role: 'assistant', text: 'Clicking.', at: 0 },
    called('toolu_1', 'click', { ref: 'e1' }),
    result('toolu_1', 'Clicked.'),
  ];
  await openai().complete({ instructions: '', items: foreign, tools: [click] });

  assert.deepEqual(fake.seen[0]?.body.input, [
    { role: 'user', content: 'Open the cart' },
    { role: 'assistant', content: 'Clicking.' },
    { type: 'function_call', call_id: 'toolu_1', name: 'click', arguments: '{"ref":"e1"}' },
    { type: 'function_call_output', call_id: 'toolu_1', output: 'Clicked.' },
  ]);
});

test('openai: a call the session never answered is answered as not run, and a picture rides with its result', async () => {
  fake.reply(done('ok'));
  const items: Item[] = [
    person('Look'),
    called('c1', 'click', { ref: 'e1' }),
    called('c2', 'click', { ref: 'e2' }),
    result('c1', { kind: 'ok', output: 'Screenshot taken.', data: { steps: [], images: [{ mime: 'image/png', base64: 'aGVsbG8=', width: 800, height: 600 }] } }),
  ];
  await openai().complete({ instructions: '', items, tools: [click] });

  assert.deepEqual(fake.seen[0]?.body.input.slice(3), [
    {
      type: 'function_call_output',
      call_id: 'c1',
      output: [
        { type: 'input_text', text: 'Screenshot taken.' },
        { type: 'input_image', image_url: 'data:image/png;base64,aGVsbG8=' },
      ],
    },
    { type: 'function_call_output', call_id: 'c2', output: 'Error: not_run: Not executed.' },
  ]);
});

test('openai: a call in a reply is answered even when the session did not keep it', async () => {
  fake.reply(toolReply, done('ok'));
  const model = openai();
  const reply = await model.complete({ instructions: '', items: [person('go')], tools: [click, remember] });
  const kept = reply.items.filter((item) => item.kind !== 'tool_call');
  await model.complete({ instructions: '', items: [person('go'), ...kept, person('stop there')], tools: [] });

  assert.deepEqual(fake.seen[1]?.body.input.slice(1 + toolReply.output.length), [
    { type: 'function_call_output', call_id: 'call_1', output: 'Error: not_run: Not executed.' },
    { type: 'function_call_output', call_id: 'call_2', output: 'Error: not_run: Not executed.' },
    { role: 'user', content: 'stop there' },
  ]);
});

test('openai: an output shape is sent as a JSON schema format, and extra request fields pass through', async () => {
  fake.reply(done('{"n":1}'));
  const schema = { type: 'object', properties: { n: { type: 'number' } } };
  await openai({ body: { reasoning: { effort: 'high' }, text: { verbosity: 'low' } } }).complete({ instructions: '', items: [person('go')], tools: [], output: schema });
  const body = fake.seen[0]?.body;
  assert.deepEqual(body.text, { verbosity: 'low', format: { type: 'json_schema', name: 'answer', schema } });
  assert.deepEqual(body.reasoning, { effort: 'high' });
  assert.equal(body.tools, undefined);
});

test('openai: a reply cut off by the output limit stops with length, and a failed one throws', async () => {
  fake.reply({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [], usage: { input_tokens: 1, output_tokens: 9 } });
  const cut = await openai().complete({ instructions: '', items: [person('go')], tools: [] });
  assert.equal(cut.stop, 'length');
  assert.deepEqual(cut.items, []);

  fake.reply({ status: 'failed', error: { code: 'server_error', message: 'the model crashed' }, output: [] });
  await assert.rejects(openai().complete({ instructions: '', items: [person('go')], tools: [] }), /the response failed: the model crashed/);
});

test('openai: kind and what it supports', () => {
  const model = openai({ contextTokens: 272_000 });
  assert.equal(model.kind, 'openai');
  assert.equal(model.name, 'gpt-5.5');
  assert.equal(model.contextTokens, 272_000);
  assert.deepEqual(model.supports, { steering: true, answerLaterTools: false, ownBrowserTools: false });
});
