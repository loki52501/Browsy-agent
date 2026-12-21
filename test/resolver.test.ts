import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from '../src/resolver.ts';
import { openStore } from '../src/store.ts';
import type { EventStore, Inbound, Judge, ModelChoice, Role, Task, TaskId } from '../src/contracts.ts';

const DEFAULTS: Record<Role, ModelChoice> = {
  lead: { endpoint: 'anthropic', model: 'claude-big' },
  judge: { endpoint: 'anthropic', model: 'claude-small' },
};
const LAPTOP = 'laptop' as TaskId;
const FLIGHT = 'flight' as TaskId;
const OTHER_CHAT = 'other' as TaskId;

/** Chat 5 has a laptop task in thread 11 (message 100 was about it) and a flight task; chat 9 has its own task. */
function world(): EventStore {
  const store = openStore({ defaults: DEFAULTS });
  const create = (taskId: TaskId, title: string, chatId: number) =>
    store.append({ type: 'task.created', taskId, title, request: title, channel: { kind: 'telegram', chatId }, model: DEFAULTS.lead });
  create(LAPTOP, 'Cheapest laptop', 5);
  store.append({ type: 'task.thread', taskId: LAPTOP, threadId: 11 });
  store.append({ type: 'channel.sent', taskId: LAPTOP, channel: { kind: 'telegram', chatId: 5 }, messageId: 100 });
  create(FLIGHT, 'Flight to Rome', 5);
  create(OTHER_CHAT, 'Someone else', 9);
  return store;
}

function message(text: string, extra: { threadId?: number; replyTo?: number; chatId?: number } = {}): Inbound {
  return {
    channel: { kind: 'telegram', chatId: extra.chatId ?? 5, ...(extra.threadId === undefined ? {} : { threadId: extra.threadId }) },
    messageId: 500,
    text,
    ...(extra.replyTo === undefined ? {} : { replyToMessageId: extra.replyTo }),
  };
}

function judge(verdict: { taskId?: TaskId; confidence: number } | Error) {
  const asked: { text: string; open: TaskId[] }[] = [];
  const fake: Judge = {
    async splitTasks(text: string) {
      return [text];
    },
    async whichTask(text: string, open: Task[]) {
      asked.push({ text, open: open.map((t) => t.id) });
      if (verdict instanceof Error) throw verdict;
      return verdict;
    },
    async nameTask() {
      return 'unused';
    },
  };
  return { fake, asked };
}

test('a: a message in a task thread goes to that task without asking the judge', async () => {
  const { fake, asked } = judge({ taskId: FLIGHT, confidence: 1 });
  assert.deepEqual(await resolve(message('cheaper', { threadId: 11 }), world().state(), fake), { kind: 'existing', taskId: LAPTOP });
  assert.equal(asked.length, 0);
});

test('b: a reply to a message we sent about a task goes to that task', async () => {
  assert.deepEqual(await resolve(message('cheaper', { replyTo: 100 }), world().state(), undefined), { kind: 'existing', taskId: LAPTOP });
});

test('a and b: a thread or reply pointing at a finished task still resolves to it', async () => {
  const store = world();
  store.append({ type: 'task.done', taskId: LAPTOP, answer: '$449' });
  assert.deepEqual(await resolve(message('thanks', { threadId: 11 }), store.state(), undefined), { kind: 'existing', taskId: LAPTOP });
  assert.deepEqual(await resolve(message('thanks', { replyTo: 100 }), store.state(), undefined), { kind: 'existing', taskId: LAPTOP });
});

test('a reply to a message in another chat with the same id does not match', async () => {
  const result = await resolve(message('hello', { replyTo: 100, chatId: 9 }), world().state(), undefined);
  assert.deepEqual(result, { kind: 'ask', candidates: [OTHER_CHAT] });
});

test('c: with no open task in the chat the message is a new task', async () => {
  const store = world();
  store.append({ type: 'task.done', taskId: LAPTOP, answer: 'x' });
  store.append({ type: 'task.stopped', taskId: FLIGHT });
  const { fake, asked } = judge({ taskId: LAPTOP, confidence: 1 });
  assert.deepEqual(await resolve(message('book a table'), store.state(), fake), { kind: 'new' });
  assert.equal(asked.length, 0);
});

test('d: a confident judge picks an open task, and sees only this chat\'s open tasks', async () => {
  const { fake, asked } = judge({ taskId: FLIGHT, confidence: 0.8 });
  assert.deepEqual(await resolve(message('window seat'), world().state(), fake), { kind: 'existing', taskId: FLIGHT });
  assert.deepEqual(asked, [{ text: 'window seat', open: [LAPTOP, FLIGHT] }]);
});

test('d: a confident judge with no task means a new task', async () => {
  const { fake } = judge({ confidence: 0.95 });
  assert.deepEqual(await resolve(message('book a table'), world().state(), fake), { kind: 'new' });
});

test('d: an unsure judge means asking, with the open tasks as candidates', async () => {
  const { fake } = judge({ taskId: FLIGHT, confidence: 0.79 });
  assert.deepEqual(await resolve(message('cheaper'), world().state(), fake), { kind: 'ask', candidates: [LAPTOP, FLIGHT] });
});

test('d: a judge naming a task that is not open, or failing, means asking', async (t) => {
  t.mock.method(console, 'error', () => {});
  const ask = { kind: 'ask', candidates: [LAPTOP, FLIGHT] };
  assert.deepEqual(await resolve(message('x'), world().state(), judge({ taskId: OTHER_CHAT, confidence: 1 }).fake), ask);
  assert.deepEqual(await resolve(message('x'), world().state(), judge(new Error('model down')).fake), ask);
});

test('e: without a judge an unplaced message means asking', async () => {
  assert.deepEqual(await resolve(message('cheaper'), world().state(), undefined), { kind: 'ask', candidates: [LAPTOP, FLIGHT] });
});
