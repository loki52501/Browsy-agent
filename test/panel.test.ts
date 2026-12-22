import { test } from 'node:test';
import { request } from 'node:http';
import assert from 'node:assert/strict';
import { startPanel } from '../src/panel/server.ts';
import { openStore } from '../src/store.ts';
import type { EventStore, ModelChoice, Role, TaskControl, TaskId } from '../src/contracts.ts';

const DEFAULTS: Record<Role, ModelChoice> = {
  lead: { endpoint: 'anthropic', model: 'claude-big' },
  judge: { endpoint: 'anthropic', model: 'claude-small' },
};
const ROUTER = {
  endpoints: () => [
    { name: 'anthropic', kind: 'anthropic' as const, contextTokens: 200_000 },
    { name: 'openai', kind: 'openai' as const, contextTokens: 128_000 },
  ],
};
const T1 = 't1' as TaskId;
const T2 = 't2' as TaskId;

function seed(store: EventStore): void {
  for (const taskId of [T1, T2]) {
    store.append({ type: 'task.created', taskId, title: `Task ${taskId}`, request: 'do it', channel: { kind: 'telegram', chatId: 5 }, model: DEFAULTS.lead });
  }
  store.append({ type: 'task.started', taskId: T1 });
}

async function panel(t: { after(fn: () => Promise<void>): void }, trustedHosts?: string[]) {
  const store = openStore({ defaults: DEFAULTS });
  seed(store);
  const stops: TaskId[] = [];
  const control: TaskControl = { start() {}, deliver() {}, stop: (id) => stops.push(id) };
  const server = await startPanel({ store, control, router: ROUTER, port: 0, trustedHosts });
  t.after(() => server.close());
  return { store, stops, url: server.url };
}

async function post(url: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/** Reads an SSE response until `done` holds for the text so far. */
async function readUntil(res: Response, done: (text: string) => boolean): Promise<string> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let text = '';
  const deadline = setTimeout(() => reader.cancel(), 3000);
  try {
    while (!done(text)) {
      const { value, done: ended } = await reader.read();
      if (ended) throw new Error(`stream ended before the expected events:\n${text}`);
      text += decoder.decode(value, { stream: true });
    }
    return text;
  } finally {
    clearTimeout(deadline);
    await reader.cancel().catch(() => {});
  }
}

function sseEvents(text: string): { id: number; type: string }[] {
  return text
    .split('\n\n')
    .filter((block) => block.includes('data: '))
    .map((block) => {
      const id = Number(/^id: (\d+)$/m.exec(block)?.[1]);
      const data = JSON.parse(/^data: (.*)$/m.exec(block)?.[1] ?? '{}') as { type: string };
      return { id, type: data.type };
    });
}

test('GET / serves the self-contained page', async (t) => {
  const { url } = await panel(t);
  const res = await fetch(url + '/');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /text\/html/);
  const html = await res.text();
  assert.match(html, /<title>Browsy monitor<\/title>/);
  assert.doesNotMatch(html, /(src|href)=["']https?:/, 'no external resources');
  assert.doesNotMatch(html, /innerHTML/);
});

test('GET /api/state returns tasks, models and endpoints', async (t) => {
  const { url } = await panel(t);
  const state = (await (await fetch(url + '/api/state')).json()) as Record<string, unknown>;
  const tasks = state.tasks as { id: string; status: string }[];
  assert.deepEqual(tasks.map((task) => [task.id, task.status]), [['t1', 'running'], ['t2', 'queued']]);
  assert.deepEqual(state.models, DEFAULTS);
  assert.deepEqual(state.endpoints, ROUTER.endpoints());
  assert.equal(state.lastSeq, 3);
});

test('GET /api/state?chatId= shows one person\'s tasks only, and lists every chat', async (t) => {
  const { url, store } = await panel(t);
  store.append({ type: 'task.created', taskId: 't3' as TaskId, title: 'Their task', request: 'theirs', channel: { kind: 'telegram', chatId: 6 }, model: DEFAULTS.lead });
  const of = async (query: string) => (await (await fetch(url + '/api/state' + query)).json()) as { tasks: { id: string }[]; chats: number[] };
  assert.deepEqual((await of('?chatId=5')).tasks.map((task) => task.id), ['t1', 't2']);
  assert.deepEqual((await of('?chatId=6')).tasks.map((task) => task.id), ['t3']);
  assert.deepEqual((await of('?chatId=7')).tasks, []);
  assert.deepEqual((await of('')).chats.toSorted(), [5, 6]);
  assert.equal((await fetch(url + '/api/state?chatId=5;6')).status, 400);
});

test('GET /api/events filters by task and by seq', async (t) => {
  const { url } = await panel(t);
  const forT1 = (await (await fetch(url + '/api/events?taskId=t1')).json()) as { seq: number }[];
  assert.deepEqual(forT1.map((e) => e.seq), [1, 3]);
  const after = (await (await fetch(url + '/api/events?afterSeq=1')).json()) as { seq: number }[];
  assert.deepEqual(after.map((e) => e.seq), [2, 3]);
  assert.equal((await fetch(url + '/api/events?afterSeq=abc')).status, 400);
});

test('GET /api/stream sends each new event', async (t) => {
  const { store, url } = await panel(t);
  const res = await fetch(url + '/api/stream');
  assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
  setTimeout(() => store.append({ type: 'task.done', taskId: T1, answer: '$449' }), 50);
  const text = await readUntil(res, (so) => so.includes('task.done'));
  assert.deepEqual(sseEvents(text), [{ id: 4, type: 'task.done' }]);
});

test('GET /api/stream replays missed events first, from Last-Event-ID or ?afterSeq', async (t) => {
  const { store, url } = await panel(t);
  const byHeader = await fetch(url + '/api/stream?afterSeq=0', { headers: { 'last-event-id': '2' } });
  setTimeout(() => store.append({ type: 'task.stopped', taskId: T2 }), 50);
  const text = await readUntil(byHeader, (so) => so.includes('task.stopped'));
  assert.deepEqual(sseEvents(text).map((e) => e.id), [3, 4]);

  const byQuery = await fetch(url + '/api/stream?afterSeq=3');
  assert.deepEqual(sseEvents(await readUntil(byQuery, (so) => so.includes('task.stopped'))).map((e) => e.id), [4]);
});

test('POST /api/tasks/:id/stop records the request from the panel and stops the task', async (t) => {
  const { store, stops, url } = await panel(t);
  const res = await post(url + '/api/tasks/t1/stop');
  assert.equal(res.status, 202);
  assert.deepEqual(stops, [T1]);
  const last = store.events().at(-1);
  assert.deepEqual(last?.type === 'task.stop_requested' && [last.taskId, last.by], ['t1', 'panel']);
  assert.equal(store.state().tasks.get(T1)?.status, 'running', 'the runner, not the panel, marks it stopped');

  assert.equal((await post(url + '/api/tasks/nope/stop')).status, 404);
  store.append({ type: 'task.stopped', taskId: T2 });
  assert.equal((await post(url + '/api/tasks/t2/stop')).status, 409);
  assert.deepEqual(stops, [T1]);
});

test('POST /api/models follows the /model rules', async (t) => {
  const { store, url } = await panel(t);
  const keep = await post(url + '/api/models', { role: 'lead', model: 'claude-bigger' });
  assert.equal(keep.status, 200);
  assert.deepEqual(store.state().models.lead, { endpoint: 'anthropic', model: 'claude-bigger' });

  await post(url + '/api/models', { role: 'judge', endpoint: 'openai', model: 'gpt-mini' });
  assert.deepEqual(store.state().models.judge, { endpoint: 'openai', model: 'gpt-mini' });

  const unknown = await post(url + '/api/models', { role: 'lead', endpoint: 'nowhere', model: 'x' });
  assert.equal(unknown.status, 400);
  assert.match(String(unknown.body.error), /Unknown endpoint "nowhere"/);
  assert.equal((await post(url + '/api/models', { role: 'boss', model: 'x' })).status, 400);
  assert.equal((await post(url + '/api/models', '{not json')).status, 400);
  assert.deepEqual(store.state().models.lead, { endpoint: 'anthropic', model: 'claude-bigger' });
  assert.equal(store.events().filter((e) => e.type === 'settings.model').length, 2);
});

test('a write from another site is refused', async (t) => {
  const { stops, url } = await panel(t);
  const res = await post(url + '/api/tasks/t1/stop', undefined, { origin: 'https://evil.example' });
  assert.equal(res.status, 403);
  assert.deepEqual(stops, []);
});

/** GETs a path with a chosen Host header, as a proxy such as tailscale serve sends it. */
function getAs(url: string, path: string, host: string): Promise<number> {
  return new Promise((done, fail) => {
    const req = request(url + path, { headers: { host } }, (res) => {
      res.resume();
      done(res.statusCode ?? 0);
    });
    req.on('error', fail);
    req.end();
  });
}

test('a foreign Host is refused unless it is a trusted proxy name', async (t) => {
  const plain = await panel(t);
  assert.equal(await getAs(plain.url, '/api/state', 'box.tailnet.ts.net'), 403);
  const proxied = await panel(t, ['box.tailnet.ts.net']);
  assert.equal(await getAs(proxied.url, '/api/state', 'Box.Tailnet.ts.net:8443'), 200);
  assert.equal(await getAs(proxied.url, '/api/state', 'evil.example'), 403);
});
