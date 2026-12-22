import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import type { ChatMessage, ModelReply, ModelRequest, Task, TaskId } from '../src/contracts.ts';
import { anthropicEndpoint } from '../src/models/anthropic.ts';
import { openaiEndpoint } from '../src/models/openai.ts';
import { createRouter, endpointsFromEnv, modelJudge } from '../src/models/router.ts';

type Seen = { method: string; url: string; headers: IncomingMessage['headers']; body: any };
type Handler = (seen: Seen, res: ServerResponse) => void;

/** A fake provider: each request is answered by the next queued handler. */
const seen: Seen[] = [];
const queue: Handler[] = [];
let base = '';
const server = createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => (raw += chunk));
  req.on('end', () => {
    const entry = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: raw ? JSON.parse(raw) : undefined };
    seen.push(entry);
    const handler = queue.shift();
    if (handler) handler(entry, res);
    else res.writeHead(500).end('no handler queued');
  });
});
const json = (status: number, body: unknown): Handler => (_seen, res) => {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
};
const reset = (...handlers: Handler[]): void => {
  seen.length = 0;
  queue.length = 0;
  queue.push(...handlers);
};

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
  server.closeAllConnections();
  server.close();
});

const KEY = 'sk-test-SECRET-123';
const tools = [{ name: 'click', description: 'Click an element.', schema: { type: 'object', properties: { ref: { type: 'string' } } } }];
/** A tool round trip: the model asked for two clicks, both ran, and the person added a message. */
const roundTrip: ChatMessage[] = [
  { role: 'user', text: 'Open the cart' },
  {
    role: 'assistant',
    text: 'Clicking both.',
    calls: [
      { id: 'toolu_1', name: 'click', args: { ref: 'e1' } },
      { id: 'toolu_2', name: 'click', args: { ref: 'e2' } },
    ],
  },
  { role: 'tool', callId: 'toolu_1', text: 'ok' },
  { role: 'tool', callId: 'toolu_2', text: 'stale', isError: true },
  { role: 'user', text: 'Message from the user: hurry' },
];

test('anthropic: maps messages, tools and a tool round trip, and reads tool_use back', async () => {
  reset(
    json(200, {
      content: [
        { type: 'text', text: 'Next I will look.' },
        { type: 'tool_use', id: 'toolu_3', name: 'click', input: { ref: 'e9' } },
      ],
      stop_reason: 'tool_use',
      usage: { input_tokens: 10, output_tokens: 5 },
    }),
  );
  const endpoint = anthropicEndpoint({ name: 'a', baseUrl: base, apiKey: KEY });
  const reply = await endpoint.complete('claude-x', { system: 'be brief', messages: roundTrip, tools });

  assert.deepEqual(reply, { text: 'Next I will look.', calls: [{ id: 'toolu_3', name: 'click', args: { ref: 'e9' } }], usage: { cached: 0, input: 10, output: 5 }, stop: 'tool' });
  const [request] = seen;
  assert.equal(request?.url, '/v1/messages');
  assert.equal(request?.headers['x-api-key'], KEY);
  assert.ok(request?.headers['anthropic-version']);
  assert.equal(request?.body.model, 'claude-x');
  assert.equal(request?.body.system, 'be brief');
  assert.deepEqual(request?.body.tools, [{ name: 'click', description: 'Click an element.', input_schema: tools[0]?.schema }]);
  assert.deepEqual(request?.body.messages, [
    { role: 'user', content: [{ type: 'text', text: 'Open the cart' }] },
    {
      role: 'assistant',
      content: [
        { type: 'text', text: 'Clicking both.' },
        { type: 'tool_use', id: 'toolu_1', name: 'click', input: { ref: 'e1' } },
        { type: 'tool_use', id: 'toolu_2', name: 'click', input: { ref: 'e2' } },
      ],
    },
    {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' },
        { type: 'tool_result', tool_use_id: 'toolu_2', content: 'stale', is_error: true },
        { type: 'text', text: 'Message from the user: hurry' },
      ],
    },
  ]);
});

test('openai: maps messages, tools and a tool round trip, and parses tool arguments', async () => {
  reset(
    json(200, {
      choices: [
        {
          message: {
            content: null,
            tool_calls: [
              { id: 'call_a', type: 'function', function: { name: 'click', arguments: '{"ref":"e9"}' } },
              { id: 'call_b', type: 'function', function: { name: 'click', arguments: '{ref: e9' } },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage: { prompt_tokens: 7, completion_tokens: 3 },
    }),
  );
  const endpoint = openaiEndpoint({ name: 'o', baseUrl: base + '/v1', apiKey: KEY });
  const reply = await endpoint.complete('gpt-x', { system: 'be brief', messages: roundTrip, tools });

  assert.deepEqual(reply.calls, [
    { id: 'call_a', name: 'click', args: { ref: 'e9' } },
    { id: 'call_b', name: 'click', args: {} },
  ]);
  assert.match(reply.text, /not a JSON object/);
  assert.deepEqual(reply.usage, { input: 7, output: 3 });
  assert.equal(reply.stop, 'tool');
  const [request] = seen;
  assert.equal(request?.url, '/v1/chat/completions');
  assert.equal(request?.headers.authorization, `Bearer ${KEY}`);
  assert.equal(request?.body.model, 'gpt-x');
  assert.deepEqual(request?.body.tools, [{ type: 'function', function: { name: 'click', description: 'Click an element.', parameters: tools[0]?.schema } }]);
  assert.deepEqual(request?.body.messages, [
    { role: 'system', content: 'be brief' },
    { role: 'user', content: 'Open the cart' },
    {
      role: 'assistant',
      content: 'Clicking both.',
      tool_calls: [
        { id: 'toolu_1', type: 'function', function: { name: 'click', arguments: '{"ref":"e1"}' } },
        { id: 'toolu_2', type: 'function', function: { name: 'click', arguments: '{"ref":"e2"}' } },
      ],
    },
    { role: 'tool', tool_call_id: 'toolu_1', content: 'ok' },
    { role: 'tool', tool_call_id: 'toolu_2', content: 'Error: stale' },
    { role: 'user', content: 'Message from the user: hurry' },
  ]);
});

const plain = (text: string) => json(200, { content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } });
const plainOpenai = (text: string) => json(200, { choices: [{ message: { content: text }, finish_reason: 'stop' }] });
const hello: ModelRequest = { system: 's', messages: [{ role: 'user', text: 'hi' }], tools: [] };

test('the model id is a per-call argument on the same endpoint', async () => {
  reset(plain('one'), plain('two'), plainOpenai('three'), plainOpenai('four'));
  const anthropic = anthropicEndpoint({ name: 'a', baseUrl: base, apiKey: KEY });
  const openai = openaiEndpoint({ name: 'o', baseUrl: base, apiKey: KEY });
  assert.equal((await anthropic.complete('model-1', hello)).text, 'one');
  assert.equal((await anthropic.complete('model-2', hello)).text, 'two');
  assert.equal((await openai.complete('model-3', hello)).text, 'three');
  assert.equal((await openai.complete('model-4', hello)).text, 'four');
  assert.deepEqual(seen.map((s) => s.body.model), ['model-1', 'model-2', 'model-3', 'model-4']);
});

test('429 and 5xx are retried, then the reply is returned', async () => {
  reset(json(429, { error: 'slow down' }), json(503, { error: 'busy' }), plain('finally'));
  const reply = await anthropicEndpoint({ name: 'a', baseUrl: base, apiKey: KEY }).complete('m', hello);
  assert.equal(reply.text, 'finally');
  assert.equal(seen.length, 3);
});

test('a non-2xx error names the status and never the key', async () => {
  const leaky = json(401, { error: { message: `invalid x-api-key ${KEY}` } });
  reset(leaky, leaky);
  for (const endpoint of [anthropicEndpoint({ name: 'a', baseUrl: base, apiKey: KEY }), openaiEndpoint({ name: 'o', baseUrl: base, apiKey: KEY })]) {
    const error: Error = await endpoint.complete('m', hello).then(
      () => assert.fail('expected a rejection'),
      (e: Error) => e,
    );
    assert.match(error.message, /401/);
    assert.equal(error.message.includes(KEY), false);
  }
  assert.equal(seen.length, 2, '401 is not retried');
});

test('aborting the signal cancels the request', async () => {
  reset(() => {
    /* never answers */
  });
  const abort = new AbortController();
  setTimeout(() => abort.abort(new Error('stopped')), 50);
  const started = Date.now();
  await assert.rejects(anthropicEndpoint({ name: 'a', baseUrl: base, apiKey: KEY }).complete('m', { ...hello, signal: abort.signal }));
  assert.ok(Date.now() - started < 2000);
});

test('router: routes by endpoint name and rejects an unknown one', async () => {
  reset(plainOpenai('routed'));
  const router = createRouter([openaiEndpoint({ name: 'local', baseUrl: base, apiKey: KEY })]);
  assert.deepEqual(router.endpoints(), [{ name: 'local', kind: 'openai', contextTokens: 128_000 }]);
  assert.equal((await router.complete({ endpoint: 'local', model: 'qwen' }, hello)).text, 'routed');
  assert.equal(seen[0]?.body.model, 'qwen');
  await assert.rejects(router.complete({ endpoint: 'nope', model: 'x' }, hello), /Unknown model endpoint "nope"/);
});

test('endpointsFromEnv: one endpoint per key, Anthropic base from BROWSY_ANTHROPIC_BASE_URL only', async () => {
  assert.deepEqual(endpointsFromEnv({}), []);
  const endpoints = endpointsFromEnv({
    ANTHROPIC_API_KEY: KEY,
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:1/unrelated-proxy',
    BROWSY_ANTHROPIC_BASE_URL: base,
    OPENAI_API_KEY: KEY,
    OPENAI_BASE_URL: base + '/v1',
  });
  assert.deepEqual(endpoints.map((e) => [e.name, e.kind]), [['anthropic', 'anthropic'], ['openai', 'openai']]);
  reset(plain('from anthropic'), plainOpenai('from openai'));
  assert.equal((await endpoints[0]!.complete('m', hello)).text, 'from anthropic');
  assert.equal((await endpoints[1]!.complete('m', hello)).text, 'from openai');
  assert.deepEqual(seen.map((s) => s.url), ['/v1/messages', '/v1/chat/completions']);
});

test('a forced tool choice reaches both providers', async () => {
  reset(plain('x'), plainOpenai('y'));
  const forced = { ...hello, tools, toolChoice: { name: 'click' } };
  await anthropicEndpoint({ name: 'a', baseUrl: base, apiKey: KEY }).complete('m', forced);
  await openaiEndpoint({ name: 'o', baseUrl: base, apiKey: KEY }).complete('m', forced);
  assert.deepEqual(seen[0]?.body.tool_choice, { type: 'tool', name: 'click' });
  assert.deepEqual(seen[1]?.body.tool_choice, { type: 'function', function: { name: 'click' } });
});

// ---------- judge ----------

const task = (id: string, title: string, request: string): Task => ({
  id: id as TaskId,
  title,
  request,
  channel: { kind: 'telegram', chatId: 1 },
  status: 'running',
  model: { endpoint: 'a', model: 'm' },
  steps: 0,
  createdAt: 0,
  updatedAt: 0,
});
const open = [task('t1', 'Flight to Goa', 'find the cheapest flight to Goa'), task('t2', 'Laptop deals', 'find a laptop under 50k')];
const replyWith = (name: string, args: Record<string, unknown>): ModelReply => ({ text: '', calls: [{ id: 'c', name, args }], usage: { input: 1, output: 1 }, stop: 'tool' });

test('judge.whichTask: returns the chosen task and confidence from one forced tool call', async () => {
  const requests: ModelRequest[] = [];
  const judge = modelJudge(async (req) => {
    requests.push(req);
    return replyWith('pick_task', { taskId: 't2', confidence: 0.85 });
  });
  assert.deepEqual(await judge.whichTask('make it under 40k', open), { taskId: 't2', confidence: 0.85 });
  assert.equal(requests.length, 1);
  assert.deepEqual((requests[0] as { toolChoice?: unknown }).toolChoice, { name: 'pick_task' });
  assert.match(requests[0]?.messages[0]?.role === 'user' ? requests[0].messages[0].text : '', /make it under 40k/);
});

test('judge.whichTask: "none" means a new task; failures and malformed replies give confidence 0', async () => {
  const scripted = (reply: () => Promise<ModelReply>) => modelJudge(reply);
  assert.deepEqual(await scripted(async () => replyWith('pick_task', { taskId: 'none', confidence: 0.9 })).whichTask('new thing', open), { confidence: 0.9 });
  assert.deepEqual(await scripted(async () => replyWith('pick_task', { taskId: 't9', confidence: 0.9 })).whichTask('x', open), { confidence: 0 });
  assert.deepEqual(await scripted(async () => replyWith('pick_task', { taskId: 't1' })).whichTask('x', open), { confidence: 0 });
  assert.deepEqual(await scripted(async () => ({ text: 'it is t1', calls: [], usage: { input: 0, output: 0 }, stop: 'end' })).whichTask('x', open), { confidence: 0 });
  assert.deepEqual(await scripted(async () => Promise.reject(new Error('down'))).whichTask('x', open), { confidence: 0 });
  assert.deepEqual(await scripted(async () => replyWith('pick_task', { taskId: 't1', confidence: 7 })).whichTask('x', open), { taskId: 't1', confidence: 1 });
});

test('judge.nameTask: uses the model title, cut to 4 words, and gives no title (never the first words) when naming fails, saying why', async (t) => {
  const errors = t.mock.method(console, 'error', () => {});
  assert.equal(await modelJudge(async () => replyWith('name_task', { title: '"Cheap Goa flights"' })).nameTask('find flights'), 'Cheap Goa flights');
  assert.equal(await modelJudge(async () => replyWith('name_task', { title: 'one two three four five six' })).nameTask('x'), 'one two three four');
  const request = 'please find me the cheapest flight to Goa next week';
  assert.equal(await modelJudge(async () => Promise.reject(new Error('down'))).nameTask(request), '');
  assert.equal(await modelJudge(async () => replyWith('name_task', { title: 42 })).nameTask(request), '');
  assert.match(String(errors.mock.calls[0]?.arguments[0]), /The judge's name_task call failed: down/);
});

test('a model that refuses a forced tool call is asked again with the call left to it, and remembered', async () => {
  const bodies: Array<{ tool_choice?: { type: string }; system?: string }> = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}'));
    bodies.push(body);
    if (body.tool_choice?.type === 'tool') return new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'tool_choice: type "tool" and "any" are not supported for this model.' } }), { status: 400, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify({ content: [{ type: 'tool_use', id: 'c1', name: 'name_task', input: { title: 'Goa flights' } }], stop_reason: 'tool_use', usage: { input_tokens: 1, output_tokens: 1 } }), { headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  try {
    const endpoint = anthropicEndpoint({ name: 'a', apiKey: 'k' });
    const judge = modelJudge((req) => endpoint.complete('claude-refuses-forcing', req));
    assert.equal(await judge.nameTask('find flights to Goa'), 'Goa flights');
    assert.equal(await judge.nameTask('again'), 'Goa flights');
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.deepEqual(bodies.map((b) => b.tool_choice?.type), ['tool', 'auto', 'auto'], 'forced once, then left to the model, then remembered');
  assert.match(bodies[1]!.system ?? '', /Answer only by calling the name_task tool, once\./);
});

test('an Anthropic base address given with its /v1 is the same address', async () => {
  const seen: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    seen.push(String(input instanceof Request ? input.url : input));
    return new Response(JSON.stringify({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }), { headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  try {
    for (const baseUrl of ['https://api.anthropic.com/v1', 'https://api.anthropic.com/v1/', 'https://api.anthropic.com']) {
      await anthropicEndpoint({ name: 'a', baseUrl, apiKey: 'k' }).complete('claude-haiku-5-5', { system: '', messages: [{ role: 'user', text: 'hi' }], tools: [] } as never).catch(() => undefined);
    }
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.deepEqual([...new Set(seen)], ['https://api.anthropic.com/v1/messages']);
});
