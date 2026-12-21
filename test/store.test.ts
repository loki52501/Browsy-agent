import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../src/store.ts';
import type { Event, EventBody, ModelChoice, Role, TaskId } from '../src/contracts.ts';

const DEFAULTS: Record<Role, ModelChoice> = {
  lead: { endpoint: 'anthropic', model: 'claude-big' },
  judge: { endpoint: 'anthropic', model: 'claude-small' },
};
const T1 = 't1' as TaskId;
const T2 = 't2' as TaskId;

function created(taskId: TaskId, chatId = 5): EventBody {
  return { type: 'task.created', taskId, title: `Task ${taskId}`, request: 'do it', channel: { kind: 'telegram', chatId }, model: DEFAULTS.lead };
}

function logFile(): string {
  return join(mkdtempSync(join(tmpdir(), 'browsy-store-')), 'nested', 'data', 'events.jsonl');
}

test('events persist across reopen and seq continues after replay', () => {
  const file = logFile();
  const first = openStore({ file, defaults: DEFAULTS, now: () => 111 });
  assert.equal(first.append(created(T1)).seq, 1);
  assert.equal(first.append({ type: 'task.started', taskId: T1 }).seq, 2);

  const second = openStore({ file, defaults: DEFAULTS });
  assert.equal(second.state().tasks.get(T1)?.status, 'running');
  assert.equal(second.state().tasks.get(T1)?.createdAt, 111);
  assert.deepEqual(second.events().map((e) => e.seq), [1, 2]);
  assert.equal(second.append({ type: 'task.done', taskId: T1, answer: 'ok' }).seq, 3);

  const third = openStore({ file, defaults: DEFAULTS });
  assert.equal(third.state().tasks.get(T1)?.answer, 'ok');
});

test('a truncated last line is dropped and the next append still replays', () => {
  const file = logFile();
  const store = openStore({ file, defaults: DEFAULTS });
  store.append(created(T1));
  store.append({ type: 'task.started', taskId: T1 });
  appendFileSync(file, '{"type":"task.done","taskId":"t1","ans');

  const reopened = openStore({ file, defaults: DEFAULTS });
  assert.equal(reopened.events().length, 2);
  assert.equal(reopened.state().tasks.get(T1)?.status, 'running');
  assert.equal(reopened.append({ type: 'task.failed', taskId: T1, error: 'crashed' }).seq, 3);

  const again = openStore({ file, defaults: DEFAULTS });
  assert.deepEqual(again.events().map((e) => e.seq), [1, 2, 3]);
  assert.equal(again.state().tasks.get(T1)?.status, 'failed');
});

test('a whole last line without its newline is kept', () => {
  const file = logFile();
  openStore({ file, defaults: DEFAULTS }).append(created(T1));
  writeFileSync(file, readFileSync(file, 'utf8').trimEnd());

  const reopened = openStore({ file, defaults: DEFAULTS });
  reopened.append({ type: 'task.started', taskId: T1 });
  assert.equal(openStore({ file, defaults: DEFAULTS }).state().tasks.get(T1)?.status, 'running');
});

test('a damaged line before the end refuses to load', () => {
  const file = logFile();
  const store = openStore({ file, defaults: DEFAULTS });
  store.append(created(T1));
  appendFileSync(file, 'garbage\n');
  store.append({ type: 'task.started', taskId: T1 });
  assert.throws(() => openStore({ file, defaults: DEFAULTS }), /line 2 is not valid JSON/);
});

test('without a file the store keeps events in memory', () => {
  const store = openStore({ defaults: DEFAULTS });
  store.append(created(T1));
  assert.equal(store.state().tasks.size, 1);
  assert.equal(openStore({ defaults: DEFAULTS }).state().tasks.size, 0);
});

test('events filter by task returns only events that carry that task', () => {
  const store = openStore({ defaults: DEFAULTS });
  store.append(created(T1));
  store.append(created(T2));
  store.append({ type: 'clarify.asked', chatId: 5, text: 'which?', candidates: [T1, T2] });
  store.append({ type: 'settings.model', role: 'lead', choice: { endpoint: 'anthropic', model: 'x' } });
  store.append({ type: 'task.started', taskId: T1 });
  assert.deepEqual(store.events({ taskId: T1 }).map((e) => `${e.seq}:${e.type}`), ['1:task.created', '5:task.started']);
  assert.deepEqual(store.events({ afterSeq: 3 }).map((e) => e.seq), [4, 5]);
  assert.deepEqual(store.events({ taskId: T2, afterSeq: 1 }).map((e) => e.seq), [2]);
});

test('listeners see the updated state, and a throwing listener breaks nothing', (t) => {
  const errors = t.mock.method(console, 'error', () => {});
  const store = openStore({ defaults: DEFAULTS });
  const seen: string[] = [];
  store.subscribe(() => {
    throw new Error('boom');
  });
  store.subscribe((event) => {
    if ('taskId' in event) seen.push(`${event.type}:${store.state().tasks.get(event.taskId)?.status}`);
  });
  store.append(created(T1));
  store.append({ type: 'task.started', taskId: T1 });
  assert.deepEqual(seen, ['task.created:queued', 'task.started:running']);
  assert.equal(store.events().length, 2);
  assert.equal(errors.mock.callCount(), 2);
});

test('unsubscribe stops delivery', () => {
  const store = openStore({ defaults: DEFAULTS });
  const seen: number[] = [];
  const off = store.subscribe((event) => seen.push(event.seq));
  store.append(created(T1));
  off();
  store.append(created(T2));
  assert.deepEqual(seen, [1]);
});

test('an event appended by a listener reaches every listener after the one that caused it', () => {
  const store = openStore({ defaults: DEFAULTS });
  store.subscribe((event) => {
    if (event.type === 'task.created') store.append({ type: 'task.started', taskId: event.taskId });
  });
  const order: Event['type'][] = [];
  store.subscribe((event) => order.push(event.type));
  store.append(created(T1));
  assert.deepEqual(order, ['task.created', 'task.started']);
  assert.equal(store.state().tasks.get(T1)?.status, 'running');
});
