import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initialState, reduce } from '../src/state.ts';
import type { Event, EventBody, ModelChoice, Role, State, TaskId } from '../src/contracts.ts';

const DEFAULTS: Record<Role, ModelChoice> = {
  lead: { endpoint: 'anthropic', model: 'claude-big' },
  judge: { endpoint: 'anthropic', model: 'claude-small' },
};
const T1 = 't1' as TaskId;

function play(...bodies: EventBody[]): State {
  const state = initialState(DEFAULTS);
  bodies.forEach((body, i) => reduce(state, { ...body, seq: i + 1, ts: 1000 + i } as Event));
  return state;
}

const created: EventBody = {
  type: 'task.created',
  taskId: T1,
  title: 'Cheapest laptop',
  request: 'find the cheapest laptop',
  channel: { kind: 'telegram', chatId: 5 },
  model: DEFAULTS.lead,
};

test('a task runs, waits for the person, resumes and finishes', () => {
  const state = initialState(DEFAULTS);
  const steps: [EventBody, string][] = [
    [created, 'queued'],
    [{ type: 'task.started', taskId: T1 }, 'running'],
    [{ type: 'task.message', taskId: T1, text: 'under $500' }, 'running'],
    [{ type: 'task.asked', taskId: T1, question: 'Which size?' }, 'waiting_user'],
    [{ type: 'task.message', taskId: T1, text: '15 inch' }, 'running'],
    [{ type: 'task.done', taskId: T1, answer: '$449 at shop.test' }, 'done'],
  ];
  steps.forEach(([body, status], i) => {
    reduce(state, { ...body, seq: i + 1, ts: 1000 + i } as Event);
    assert.equal(state.tasks.get(T1)?.status, status, `after ${body.type}`);
  });
  const task = state.tasks.get(T1);
  assert.equal(task?.answer, '$449 at shop.test');
  assert.equal(task?.pendingQuestion, undefined);
  assert.equal(task?.createdAt, 1000);
  assert.equal(task?.updatedAt, 1005);
});

test('asking sets the pending question and an answer clears it', () => {
  const asked = play(created, { type: 'task.started', taskId: T1 }, { type: 'task.asked', taskId: T1, question: 'Which size?' });
  assert.equal(asked.tasks.get(T1)?.pendingQuestion, 'Which size?');
  reduce(asked, { type: 'task.message', taskId: T1, text: '15', seq: 4, ts: 2000 });
  assert.equal(asked.tasks.get(T1)?.pendingQuestion, undefined);
});

test('an illegal transition leaves the task unchanged and does not throw', () => {
  const stopped = play(created, { type: 'task.started', taskId: T1 }, { type: 'task.stopped', taskId: T1 });
  const before = structuredClone(stopped.tasks.get(T1));
  reduce(stopped, { type: 'task.done', taskId: T1, answer: 'late', seq: 4, ts: 5000 });
  reduce(stopped, { type: 'task.failed', taskId: T1, error: 'late', seq: 5, ts: 5001 });
  reduce(stopped, { type: 'task.started', taskId: T1, seq: 6, ts: 5002 });
  reduce(stopped, { type: 'task.asked', taskId: T1, question: 'late?', seq: 7, ts: 5003 });
  assert.deepEqual(stopped.tasks.get(T1), before);

  const done = play(created, { type: 'task.started', taskId: T1 }, { type: 'task.done', taskId: T1, answer: 'first' });
  reduce(done, { type: 'task.message', taskId: T1, text: 'more', seq: 4, ts: 5000 });
  assert.equal(done.tasks.get(T1)?.status, 'done');
  assert.equal(done.tasks.get(T1)?.answer, 'first');
});

test('a queued task cannot ask or be resumed by a message before it starts', () => {
  const state = play(created, { type: 'task.asked', taskId: T1, question: 'early?' }, { type: 'task.message', taskId: T1, text: 'hi' });
  assert.equal(state.tasks.get(T1)?.status, 'queued');
  assert.equal(state.tasks.get(T1)?.pendingQuestion, undefined);
});

test('a queued task can be stopped or fail before it starts', () => {
  assert.equal(play(created, { type: 'task.stopped', taskId: T1 }).tasks.get(T1)?.status, 'stopped');
  assert.equal(play(created, { type: 'task.failed', taskId: T1, error: 'no browser' }).tasks.get(T1)?.error, 'no browser');
});

test('events about unknown tasks are ignored', () => {
  const ghost = 'ghost' as TaskId;
  const state = play(
    { type: 'task.started', taskId: ghost },
    { type: 'task.done', taskId: ghost, answer: 'x' },
    { type: 'browser.opened', taskId: ghost, provider: 'local', liveViewUrl: 'https://live.test/1' },
    { type: 'task.thread', taskId: ghost, threadId: 3 },
  );
  assert.equal(state.tasks.size, 0);
});

test('steps, live view and thread are recorded on the task', () => {
  const action: EventBody = {
    type: 'step.action',
    taskId: T1,
    step: 1,
    action: { tool: 'click', ref: 'e1' },
    result: { ok: true },
    record: { i: 1, tool: 'click', sig: 'click:e1', ok: true, mutating: true, effect: 'changed', fpAfter: 'f', urlAfter: 'u' },
  };
  const state = play(
    created,
    { type: 'task.thread', taskId: T1, threadId: 42 },
    { type: 'task.started', taskId: T1 },
    { type: 'browser.opened', taskId: T1, provider: 'notte', liveViewUrl: 'https://live.test/1' },
    action,
    { ...action, step: 2 },
  );
  const task = state.tasks.get(T1);
  assert.equal(task?.steps, 2);
  assert.equal(task?.liveViewUrl, 'https://live.test/1');
  assert.deepEqual(task?.channel, { kind: 'telegram', chatId: 5, threadId: 42 });
});

test('sent messages, clarify questions and model settings are recorded', () => {
  const state = play(
    created,
    { type: 'channel.sent', taskId: T1, channel: { kind: 'telegram', chatId: 5 }, messageId: 77 },
    { type: 'clarify.asked', chatId: 5, text: 'cheaper', candidates: [T1] },
    { type: 'settings.model', role: 'judge', choice: { endpoint: 'openai', model: 'gpt-mini' } },
  );
  assert.equal(state.sent.get('5:77'), T1);
  assert.deepEqual(state.clarify.get(5), { text: 'cheaper', candidates: [T1] });
  assert.deepEqual(state.models.judge, { endpoint: 'openai', model: 'gpt-mini' });
  assert.deepEqual(state.models.lead, DEFAULTS.lead);

  reduce(state, { type: 'clarify.resolved', chatId: 5, seq: 9, ts: 9 });
  assert.equal(state.clarify.has(5), false);
});
