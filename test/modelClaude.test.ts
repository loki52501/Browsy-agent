import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Item } from '../src/contracts.ts';
import { BROWSER_RULES, TAB_RULES } from '../src/models/claudeBrowser.ts';
import { ClaudeModel } from '../src/models/claudeModel.ts';
import { agent, bare, called, fakeKey, fakeProvider, person, result, tool } from './modelFake.ts';

let fake: Awaited<ReturnType<typeof fakeProvider>>;
before(async () => {
  fake = await fakeProvider();
});
after(() => fake.close());

const claude = (extra: Partial<ConstructorParameters<typeof ClaudeModel>[0]> = {}): ClaudeModel =>
  new ClaudeModel({ apiKey: fakeKey(), baseUrl: fake.base, model: 'claude-opus-5-5', ...extra });

const browserTools = ['navigate', 'click', 'type', 'key', 'read_page', 'find', 'screenshot', 'tabs', 'actions'].map((name) => tool(name));
const runJs = tool('run_js', 'code');
const remember = tool('remember', 'you', { note: { type: 'string' } });
const tools = [...browserTools, runJs, remember];

const said = (text: string) => ({ content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 1 } });
/** Thinking, a line of text, a batch of three member calls and one plain call. */
const toolReply = {
  content: [
    { type: 'thinking', thinking: '', signature: 'sig-1' },
    { type: 'text', text: 'Searching.' },
    { type: 'tool_use', id: 'tu_1', name: 'left_click', toolset_name: 'browser', input: { target: { type: 'ref', ref: 'e3' } } },
    { type: 'tool_use', id: 'tu_2', name: 'type', toolset_name: 'browser', input: { text: 'dune' } },
    { type: 'tool_use', id: 'tu_3', name: 'right_click', toolset_name: 'browser', input: { target: { type: 'coordinate', x: 40, y: 12 }, tab_id: 't2' } },
    { type: 'tool_use', id: 'tu_4', name: 'remember', input: { note: 'likes aisle seats' } },
  ],
  stop_reason: 'tool_use',
  usage: { input_tokens: 100, cache_creation_input_tokens: 400, cache_read_input_tokens: 500, output_tokens: 50 },
};

test('claude: browser tools go out as one browser toolset entry and the rest as plain tools', async () => {
  fake.reply(said('hi'));
  const model = claude();
  await model.complete({ instructions: 'Be brief.', items: [person('hi')], tools });

  const { url, headers, body } = fake.seen[0]!;
  assert.equal(url, '/v1/messages');
  assert.equal(headers['x-api-key'], fakeKey());
  assert.equal(headers['anthropic-version'], '2026-10-21');
  assert.equal(body.model, 'claude-opus-5-5');
  assert.equal(body.system, 'Be brief.');
  assert.equal(typeof body.max_tokens, 'number');
  assert.deepEqual(body.messages, [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]);

  const [toolset, ...plain] = body.tools;
  assert.equal(toolset.type, 'browser_toolset_20260801');
  assert.equal(toolset.name, undefined, 'a toolset entry takes no name');
  const off = Object.keys(toolset.configs).filter((member) => toolset.configs[member].enabled === false);
  const on = Object.keys(toolset.configs).filter((member) => toolset.configs[member].enabled === true);
  assert.deepEqual(on, ['javascript_exec'], 'an optional member is switched on when a tool carries it');
  for (const member of ['zoom', 'hover', 'left_click_drag', 'left_mouse_down', 'scroll', 'scroll_to', 'wait', 'get_page_text', 'form_input', 'new_tab', 'list_tabs']) {
    assert.ok(off.includes(member), `${member} has no tool here, so it is switched off`);
  }
  for (const member of ['navigate', 'left_click', 'right_click', 'double_click', 'type', 'key', 'read_page', 'find', 'screenshot']) {
    assert.equal(toolset.configs[member], undefined, `${member} is carried by a tool, so it keeps its default`);
  }
  assert.deepEqual(
    plain.map((entry: any) => entry.name),
    ['tabs', 'actions', 'remember'],
    'tools that no member carries are offered as plain tools',
  );
  assert.deepEqual(plain[2], { name: 'remember', description: 'The remember tool.', input_schema: remember.inputs });
  assert.deepEqual(body.tools, model.present(tools), 'present() is the form the request carries');
});

test('claude: with no browser tool there is no toolset entry, and custom rules replace the defaults', () => {
  assert.deepEqual(claude().present([remember]), [{ name: 'remember', description: 'The remember tool.', input_schema: remember.inputs }]);

  const look = tool('look');
  const model = claude({ rules: [{ member: 'screenshot', tool: 'look', args: () => ({}) }] });
  const [toolset, ...plain] = model.present([look, tool('navigate')]) as any[];
  assert.equal(toolset.configs.screenshot, undefined);
  assert.deepEqual(toolset.configs.navigate, { enabled: false });
  assert.deepEqual(plain.map((entry) => entry.name), ['navigate'], 'a browser tool no rule names is offered as a plain tool');
});

test('claude: member calls come back as calls of our tools with our arguments', async () => {
  fake.reply(toolReply);
  const reply = await claude().complete({ instructions: '', items: [person('Find Dune')], tools });

  const [sealed, ...rest] = reply.items;
  assert.equal(sealed?.kind === 'reasoning' && sealed.provider, 'anthropic');
  assert.deepEqual(bare(rest), [
    { kind: 'message', role: 'assistant', text: 'Searching.' },
    { kind: 'tool_call', id: 'tu_1', name: 'click', args: { ref: 'e3' } },
    { kind: 'tool_call', id: 'tu_2', name: 'type', args: { text: 'dune' } },
    { kind: 'tool_call', id: 'tu_3', name: 'click', args: { x: 40, y: 12, button: 'right', tab: 't2' } },
    { kind: 'tool_call', id: 'tu_4', name: 'remember', args: { note: 'likes aisle seats' } },
  ]);
  assert.equal(reply.stop, 'tool');
  assert.equal(reply.usage.input, 1000);
  assert.equal(reply.usage.cached, 500);
  assert.equal(reply.usage.output, 50);
  // Opus 5.5 list price per million: 100 fresh at $4, 400 written at $5, 500 read at $0.20, 50 out at $20.
  assert.ok(Math.abs(reply.usage.costUsd - 0.0035) < 1e-12);
});

test('claude: the next request sends the reply back as it came and answers every call in one user message', async () => {
  fake.reply(toolReply, said('Done.'));
  const model = claude();
  const first: Item[] = [person('Find Dune')];
  const reply = await model.complete({ instructions: 'Be brief.', items: first, tools });
  const next: Item[] = [
    ...first,
    ...reply.items,
    result('tu_1', 'Clicked the search box.'),
    result('tu_2', { kind: 'error', errorClass: 'not_focused', message: 'nothing is focused' }),
    result('tu_4', 'Noted.'),
    person('hurry'),
  ];
  await model.complete({ instructions: 'Be brief.', items: next, tools });

  const [, second] = fake.seen;
  assert.deepEqual(second?.body.tools, fake.seen[0]?.body.tools, 'the tools do not change between requests');
  assert.deepEqual(second?.body.messages, [
    { role: 'user', content: [{ type: 'text', text: 'Find Dune' }] },
    { role: 'assistant', content: toolReply.content },
    {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'tu_1', toolset_name: 'browser', content: [{ type: 'text', text: 'Clicked the search box.' }] },
        { type: 'tool_result', tool_use_id: 'tu_2', toolset_name: 'browser', content: 'not_focused: nothing is focused', is_error: true },
        { type: 'tool_result', tool_use_id: 'tu_3', toolset_name: 'browser', content: 'Not executed: an earlier action in this turn failed.', is_error: true },
        { type: 'tool_result', tool_use_id: 'tu_4', content: 'Noted.' },
        { type: 'text', text: 'hurry' },
      ],
    },
  ]);
});

test('claude: tab results carry one browser_state block, and a screenshot carries its picture', async () => {
  fake.reply(
    {
      content: [
        { type: 'tool_use', id: 'tu_1', name: 'new_tab', toolset_name: 'browser', input: {} },
        { type: 'tool_use', id: 'tu_2', name: 'screenshot', toolset_name: 'browser', input: {} },
        { type: 'tool_use', id: 'tu_3', name: 'navigate', toolset_name: 'browser', input: { url: 'https://example.com' } },
        { type: 'tool_use', id: 'tu_4', name: 'list_tabs', toolset_name: 'browser', input: {} },
        { type: 'tool_use', id: 'tu_5', name: 'screenshot', toolset_name: 'browser', input: {} },
      ],
      stop_reason: 'tool_use',
      usage: { input_tokens: 1, output_tokens: 1 },
    },
    said('ok'),
  );
  const model = claude({ rules: [...BROWSER_RULES, ...TAB_RULES] });
  const reply = await model.complete({ instructions: '', items: [person('go')], tools });
  assert.deepEqual(bare(reply.items.slice(1)).map((item: any) => [item.name, item.args]), [
    ['tabs', { op: 'new' }],
    ['screenshot', {}],
    ['navigate', { url: 'https://example.com' }],
    ['tabs', { op: 'list' }],
    ['screenshot', {}],
  ]);

  const tabs = [
    { tab: 't1', title: 'Films', url: 'https://example.com/films', current: false },
    { tab: 't2', title: 'New\ntab', url: 'about:blank', current: true },
  ];
  await model.complete({
    instructions: '',
    items: [
      person('go'),
      ...reply.items,
      result('tu_1', { kind: 'ok', output: 'Opened a tab.', data: { steps: [], tabs } }),
      result('tu_2', { kind: 'ok', output: 'Screenshot taken.', data: { steps: [], images: [{ mime: 'image/jpeg', base64: 'aGVsbG8=', width: 800, height: 600 }] } }),
      result('tu_3', { kind: 'ok', output: 'Opened https://example.com', data: { tabs } }),
      result('tu_4', 'Two tabs are open.'),
      result('tu_5', 'Screenshot taken.'),
    ],
    tools,
  });

  const state = {
    type: 'browser_state',
    tabs: [
      { tab_id: 't1', title: 'Films', url: 'https://example.com/films' },
      { tab_id: 't2', title: 'New tab', url: 'about:blank', active: true },
    ],
  };
  const results = fake.seen[1]?.body.messages[2].content;
  assert.deepEqual(results[0].content, [{ ...state, state_changes: [{ type: 'tab_opened', tab_id: 't2' }] }]);
  assert.deepEqual(results[1].content, [
    { type: 'text', text: 'Screenshot taken.' },
    { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'aGVsbG8=' } },
  ]);
  assert.deepEqual(results[2].content, [{ type: 'text', text: 'Opened https://example.com' }, state]);
  assert.equal(results[3].is_error, true, 'a tab answer without a tab list cannot be sent as a success');
  assert.match(results[3].content, /^Two tabs are open\./);
  assert.equal(results[4].is_error, true, 'a screenshot answer without a picture cannot be sent as a success');
  for (const block of results) assert.equal(block.toolset_name, 'browser');
});

test('claude: calls another model wrote are sent as plain calls, or told as text when a member would carry them', async () => {
  fake.reply(said('ok'));
  const foreign: Item[] = [
    person('Find Dune'),
    { kind: 'reasoning', provider: 'openai', sealed: { reply: [{ type: 'reasoning', id: 'rs_1', encrypted_content: 'x' }] }, at: 0 },
    agent('On it.'),
    called('call_1', 'click', { ref: 'e3' }),
    called('call_2', 'remember', { note: 'likes aisle seats' }),
    result('call_1', 'Clicked.'),
    result('call_2', 'Noted.'),
  ];
  await claude().complete({ instructions: '', items: foreign, tools });

  assert.deepEqual(fake.seen[0]?.body.messages, [
    { role: 'user', content: [{ type: 'text', text: 'Find Dune' }] },
    {
      role: 'assistant',
      content: [
        { type: 'text', text: 'On it.' },
        { type: 'tool_use', id: 'call_2', name: 'remember', input: { note: 'likes aisle seats' } },
      ],
    },
    {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'call_2', content: 'Noted.' },
        { type: 'text', text: 'Earlier steps, already carried out:\nclick {"ref":"e3"}: Clicked.' },
      ],
    },
  ]);
});

test('claude: each member\'s input becomes the arguments of the tool that carries it', async () => {
  const input = (name: string, value: Record<string, unknown>, n: number) => ({ type: 'tool_use', id: `tu_${n}`, name, toolset_name: 'browser', input: value });
  fake.reply({
    content: [
      input('zoom', { region: [10, 20, 110, 80] }, 1),
      input('key', { text: 'Backspace', repeat: 3 }, 2),
      input('scroll', { target: { type: 'coordinate', x: 5, y: 6 }, scroll_direction: 'down', scroll_amount: 2 }, 3),
      input('left_click_drag', { from: { type: 'coordinate', x: 1, y: 2 }, target: { type: 'coordinate', x: 3, y: 4 } }, 4),
      input('form_input', { target: { type: 'ref', ref: 'e7' }, value: true }, 5),
      input('get_page_text', {}, 6),
      input('wait', { duration: 2 }, 7),
      input('javascript_exec', { text: 'document.title' }, 8),
      input('double_click', { target: { type: 'ref', ref: 'e2' }, modifiers: 'shift' }, 9),
      input('hold_key', { text: 'shift', duration: 1 }, 10),
    ],
    stop_reason: 'tool_use',
    usage: { input_tokens: 1, output_tokens: 1 },
  });
  const offered = ['zoom', 'key', 'scroll', 'drag', 'form_input', 'read_text', 'wait', 'click'].map((name) => tool(name));
  const model = claude();
  const reply = await model.complete({ instructions: '', items: [person('look')], tools: [...offered, runJs] });
  assert.deepEqual(bare(reply.items.slice(1)).map((item: any) => [item.name, item.args]), [
    ['zoom', { region: [10, 20, 110, 80] }],
    ['key', { keys: 'Backspace Backspace Backspace' }],
    ['scroll', { x: 5, y: 6, direction: 'down', pixels: 200 }],
    ['drag', { from: { x: 1, y: 2 }, to: { x: 3, y: 4 } }],
    ['form_input', { ref: 'e7', value: true }],
    ['read_text', {}],
    ['wait', { seconds: 2 }],
    ['run_js', { code: 'document.title' }],
    ['click', { ref: 'e2', count: 2, modifiers: 'shift' }],
    ['hold_key', { text: 'shift', duration: 1 }],
  ]);
  const [toolset] = model.present([...offered, runJs]) as any[];
  assert.deepEqual(toolset.configs.hold_key, { enabled: false }, 'a member that is switched off still comes back under its own name if Claude calls it');
});

test('claude: a request without the browser tools tells earlier member calls as text', async () => {
  fake.reply(toolReply, said('Stopping.'));
  const model = claude();
  const reply = await model.complete({ instructions: '', items: [person('Find Dune')], tools });
  const items: Item[] = [person('Find Dune'), ...reply.items, result('tu_1', 'Clicked.'), result('tu_4', 'Noted.'), person('Stop and report.')];
  await model.complete({ instructions: '', items, tools: [] });

  const { body } = fake.seen[1]!;
  assert.equal(body.tools, undefined);
  const sent = JSON.stringify(body.messages);
  assert.ok(!sent.includes('toolset_name'), 'no member call is sent when the toolset is not offered');
  assert.deepEqual(body.messages[1].content, [{ type: 'text', text: 'Searching.' }]);
  assert.match(body.messages[2].content[0].text, /^Earlier steps, already carried out:\nclick \{"ref":"e3"\}: Clicked\./);
  assert.deepEqual(body.messages[2].content.at(-1), { type: 'text', text: 'Stop and report.' });
});

test('claude: a conversation that starts mid-way still opens with a user message', async () => {
  fake.reply(said('ok'));
  await claude().complete({ instructions: '', items: [agent('Still looking.'), result('gone', 'Clicked.'), person('and?')], tools });
  const roles = fake.seen[0]?.body.messages.map((message: any) => message.role);
  assert.deepEqual(roles, ['user', 'assistant', 'user']);
  assert.match(fake.seen[0]?.body.messages[2].content[0].text, /^Result of an earlier tool call:\nClicked\./);
});

test('claude: an output shape, extra fields and headers are sent; a cut-off reply stops with length; a refusal throws', async () => {
  fake.reply({ content: [{ type: 'text', text: '{"n":' }], stop_reason: 'max_tokens', usage: { input_tokens: 1, output_tokens: 9 } });
  const schema = { type: 'object', properties: { n: { type: 'number' } }, required: ['n'], additionalProperties: false };
  const model = claude({ maxOutputTokens: 9, body: { output_config: { effort: 'high' } }, headers: { 'anthropic-beta': 'some-beta' } });
  const cut = await model.complete({ instructions: '', items: [person('go')], tools: [], output: schema });
  assert.equal(cut.stop, 'length');
  const { headers, body } = fake.seen[0]!;
  assert.equal(body.max_tokens, 9);
  assert.equal(headers['anthropic-beta'], 'some-beta');
  assert.deepEqual(body.output_config, { effort: 'high', format: { type: 'json_schema', schema } }, 'the output shape joins the caller\'s own output settings');
  assert.equal(body.tools, undefined);
  assert.equal(body.system, undefined);

  fake.reply({ content: [], stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'cyber' }, usage: { input_tokens: 1, output_tokens: 0 } });
  await assert.rejects(claude().complete({ instructions: '', items: [person('go')], tools: [] }), /the request was refused \(cyber\)/);
});

test('claude: dropping thinking that no longer matches is asked for only when the model was created that way', async () => {
  fake.reply(said('ok'), said('ok'));
  await claude().complete({ instructions: '', items: [person('go')], tools: [] });
  await claude({ changedHistory: 'drop_thinking' }).complete({ instructions: '', items: [person('go')], tools: [] });
  const [plain, dropping] = fake.seen;
  assert.equal(plain?.body.thinking, undefined);
  assert.equal(plain?.headers['anthropic-beta'], undefined);
  assert.deepEqual(dropping?.body.thinking, { type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } });
  assert.equal(dropping?.headers['anthropic-beta'], 'thinking-binding-controls-2026-08-01');
});

test('claude: kind and what it supports', () => {
  const model = claude();
  assert.equal(model.kind, 'claude');
  assert.equal(model.name, 'claude-opus-5-5');
  assert.deepEqual(model.price, { input: 4, output: 20, cached: 0.2, written: 5 });
  assert.deepEqual(model.supports, { steering: true, answerLaterTools: false, ownBrowserTools: true });
});

test('structured output is sent with every object closed, as the API requires', async () => {
  fake.reply(said('{"verdict":"pass"}'));
  const schema = { type: 'object', properties: { verdict: { type: 'string' }, notes: { type: 'object', properties: { why: { type: 'string' } } } }, required: ['verdict'] };
  await claude().complete({ instructions: 'check', items: [person('x')], tools: [], output: schema, signal: new AbortController().signal } as never);
  const sent = fake.seen.at(-1)?.body as { output_config?: { format?: { schema?: Record<string, any> } } };
  assert.equal(sent.output_config?.format?.schema?.additionalProperties, false);
  assert.equal(sent.output_config?.format?.schema?.properties?.notes?.additionalProperties, false);
  assert.equal((schema as Record<string, unknown>).additionalProperties, undefined, "the caller's schema is not changed");
});
