import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Task, TaskId } from '../src/contracts.ts';
import { decide, systemOneJudge } from '../src/judge/systemone.ts';

const task = (id: string, extra: Partial<Task> = {}): Task => ({
  id: id as TaskId,
  title: id,
  request: 'do ' + id,
  channel: { kind: 'telegram', chatId: 1 },
  status: 'running',
  model: { endpoint: 'e', model: 'm' },
  steps: 0,
  createdAt: 0,
  updatedAt: 0,
  ...extra,
});
const open = [task('laptop order'), task('table at Lucas')];

test('one task says yes: the message goes to that task', () => {
  assert.deepEqual(decide(open, { starts_new: 0.05, task_0: 0.1, task_1: 0.93 }), { taskId: 'table at Lucas', confidence: 0.93 });
});

test('new says yes and every task says no: a new task', () => {
  assert.deepEqual(decide(open, { starts_new: 0.95, task_0: 0.05, task_1: 0.1 }), { confidence: 0.95 });
});

test('two tasks say yes: not settled', () => {
  assert.equal(decide(open, { starts_new: 0.1, task_0: 0.9, task_1: 0.85 }).confidence, 0);
});

test('a task and new both say yes: not settled', () => {
  assert.equal(decide(open, { starts_new: 0.9, task_0: 0.9, task_1: 0.1 }).confidence, 0);
});

test('nothing says yes: not settled', () => {
  assert.equal(decide(open, { starts_new: 0.5, task_0: 0.5, task_1: 0.4 }).confidence, 0);
});

test('new says yes but a task is in the unsure band: not settled', () => {
  assert.equal(decide(open, { starts_new: 0.9, task_0: 0.5, task_1: 0.1 }).confidence, 0);
});

async function fake(reply: (body: any) => { status: number; body: unknown }) {
  const seen: { auth?: string; body?: any } = {};
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      seen.auth = req.headers.authorization;
      seen.body = JSON.parse(raw);
      const out = reply(seen.body);
      res.writeHead(out.status, { 'content-type': 'application/json' }).end(JSON.stringify(out.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { seen, baseUrl, close: () => new Promise((resolve) => server.close(resolve)) };
}

test('asks one question per running task plus the new-task question, and reads the answers', async () => {
  const api = await fake(() => ({
    status: 200,
    body: { model: 'jev-1.16.0', answers: { starts_new: { type: 'noul', noul: 0.04 }, task_0: { type: 'noul', noul: 0.97 }, task_1: { type: 'noul', noul: 0.02 } } },
  }));
  try {
    const calls: unknown[] = [];
    const judge = systemOneJudge({ apiKey: 'k-secret', baseUrl: api.baseUrl, onCall: (call) => calls.push(call) });
    const verdict = await judge.whichTask('make it the 16 inch one', [task('laptop order', { pendingQuestion: 'Which size?' }), open[1]!]);
    assert.deepEqual(verdict, { taskId: 'laptop order', confidence: 0.97 });
    assert.equal(api.seen.auth, 'Bearer k-secret');
    assert.equal(api.seen.body.state.message, 'make it the 16 inch one');
    assert.deepEqual(Object.keys(api.seen.body.questions), ['starts_new', 'task_0', 'task_1']);
    assert.match(api.seen.body.questions.task_0.instructions, /Which size\?/);
    assert.equal(calls.length, 1);
  } finally {
    await api.close();
  }
});

test('a failed call is an error, never an answer', async () => {
  const api = await fake(() => ({ status: 429, body: { detail: 'slow down' } }));
  try {
    const judge = systemOneJudge({ apiKey: 'k-secret', baseUrl: api.baseUrl });
    await assert.rejects(judge.whichTask('hello', open), (error: Error) => /429/.test(error.message) && !error.message.includes('k-secret'));
  } finally {
    await api.close();
  }
});

test('a reply that skips a question is an error', async () => {
  const api = await fake(() => ({ status: 200, body: { answers: { starts_new: { type: 'noul', noul: 0.9 } } } }));
  try {
    await assert.rejects(systemOneJudge({ apiKey: 'k', baseUrl: api.baseUrl }).whichTask('hello', open), /unanswered/);
  } finally {
    await api.close();
  }
});
