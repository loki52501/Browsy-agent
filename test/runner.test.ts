import test from 'node:test';
import assert from 'node:assert/strict';
import type { BrowserProvider, ModelChoice, RunTaskDeps, TaskId, TaskOutcome } from '../src/contracts.ts';
import { createInbox, createRunner } from '../src/runner.ts';
import { openStore } from '../src/store.ts';

const choice: ModelChoice = { endpoint: 'fake', model: 'm1' };
const browser: BrowserProvider = { name: 'none', open: () => Promise.reject(new Error('not used')) };
const router = { complete: () => Promise.reject(new Error('not used')), endpoints: () => [{ name: 'fake', kind: 'openai' as const, contextTokens: 50_000 }] };

function setup(runTask: (deps: RunTaskDeps) => Promise<TaskOutcome>, maxConcurrent = 3) {
  const store = openStore({ defaults: { lead: choice, judge: choice } });
  const runner = createRunner({ store, router, browser, runTask, maxSteps: 5, maxConcurrent });
  const create = (id: string) => {
    const taskId = id as TaskId;
    store.append({ type: 'task.created', taskId, title: id, request: 'do ' + id, channel: { kind: 'telegram', chatId: 1 }, model: choice });
    return taskId;
  };
  const status = (id: TaskId) => store.state().tasks.get(id)?.status;
  return { store, runner, create, status };
}

test('a finished run is recorded as done with its answer', async () => {
  const { runner, create, store } = setup(async () => ({ kind: 'done', answer: '42' }));
  const id = create('a');
  runner.start(id);
  await runner.idle();
  assert.equal(store.state().tasks.get(id)?.status, 'done');
  assert.equal(store.state().tasks.get(id)?.answer, '42');
});

test('a run that throws is recorded as failed', async () => {
  const { runner, create, store } = setup(async () => {
    throw new Error('boom');
  });
  const id = create('a');
  runner.start(id);
  await runner.idle();
  assert.equal(store.state().tasks.get(id)?.status, 'failed');
  assert.match(store.state().tasks.get(id)?.error ?? '', /boom/);
});

test('a delivered message reaches the waiting run', async () => {
  const { runner, create, store } = setup(async (deps) => ({ kind: 'done', answer: await deps.inbox.next(deps.signal) }));
  const id = create('a');
  runner.start(id);
  runner.deliver(id, 'three people');
  await runner.idle();
  assert.equal(store.state().tasks.get(id)?.answer, 'three people');
});

test('stop aborts a running task and records it as stopped', async () => {
  const { runner, create, status } = setup(async (deps) => {
    await deps.inbox.next(deps.signal);
    return { kind: 'done', answer: 'never' };
  });
  const id = create('a');
  runner.start(id);
  runner.stop(id);
  await runner.idle();
  assert.equal(status(id), 'stopped');
});

test('starting the same task twice runs it once', async () => {
  let runs = 0;
  const { runner, create } = setup(async () => {
    runs += 1;
    return { kind: 'done', answer: 'ok' };
  });
  const id = create('a');
  runner.start(id);
  runner.start(id);
  await runner.idle();
  runner.start(id);
  await runner.idle();
  assert.equal(runs, 1);
});

test('tasks over the limit wait their turn, and a queued task can be stopped', async () => {
  const order: string[] = [];
  const gates = new Map<string, () => void>();
  const { runner, create, status } = setup(async (deps) => {
    order.push(deps.task.id);
    await new Promise<void>((resolve) => gates.set(deps.task.id, resolve));
    return { kind: 'done', answer: 'ok' };
  }, 1);
  const [a, b, c] = [create('a'), create('b'), create('c')];
  runner.start(a);
  runner.start(b);
  runner.start(c);
  await Promise.resolve();
  assert.deepEqual(order, ['a']);
  runner.stop(b);
  assert.equal(status(b), 'stopped');
  gates.get('a')?.();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(order, ['a', 'c']);
  gates.get('c')?.();
  await runner.idle();
  assert.equal(status(c), 'done');
});

test('recover fails tasks left open by an earlier process', () => {
  const { runner, create, status } = setup(async () => ({ kind: 'done', answer: 'ok' }));
  const id = create('a');
  runner.recover();
  assert.equal(status(id), 'failed');
});

test('inbox: next waits, drain empties, abort rejects', async () => {
  const inbox = createInbox();
  inbox.push('one');
  inbox.push('two');
  assert.deepEqual(inbox.drain(), ['one', 'two']);
  const pending = inbox.next(new AbortController().signal);
  inbox.push('three');
  assert.equal(await pending, 'three');
  const abort = new AbortController();
  const blocked = inbox.next(abort.signal);
  abort.abort(new Error('stop'));
  await assert.rejects(blocked, /stop/);
});
