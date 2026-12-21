import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTaskMemory } from '../src/memory/taskMemory.ts';
import type { Item, Model } from '../src/contracts.ts';

/** About 100 tokens of text, so a few of these overflow a small limit. */
const LONG = 'x'.repeat(400);

const user = (text: string): Item => ({ kind: 'message', role: 'user', text, at: 1 });
const says = (text: string): Item => ({ kind: 'message', role: 'assistant', text, at: 1 });
const call = (id: string, args: Record<string, unknown> = {}): Item => ({ kind: 'tool_call', id, name: 'read_page', args, at: 1 });
const result = (callId: string, output: string): Item => ({ kind: 'tool_result', callId, result: { kind: 'ok', output }, at: 1 });
const reasoning = (sealed: unknown): Item => ({ kind: 'reasoning', provider: 'openai', sealed, at: 1 });
const summary = (text: string, replaces: number): Item => ({ kind: 'summary', text, replaces, at: 1 });

function modelThatCompacts(compact: Model['compact']): Model {
  return {
    name: 'scripted',
    kind: 'chat',
    contextTokens: 1000,
    price: { input: 0, output: 0 },
    supports: { steering: false, answerLaterTools: false, ownBrowserTools: false },
    complete: async () => ({ items: [], usage: { input: 0, output: 0, costUsd: 0, ms: 0 }, stop: 'end' }),
    present: () => [],
    compact,
  };
}

test('items come back in the order they were added, and the list handed out is a copy', () => {
  const memory = createTaskMemory([user('find a laptop')]);
  memory.append(call('c1'));
  memory.append(result('c1', 'a page'));
  assert.deepEqual(memory.items(), [user('find a laptop'), call('c1'), result('c1', 'a page')]);

  memory.items().pop();
  assert.equal(memory.items().length, 3);
});

test('sealed reasoning is handed back as the very object the provider gave', () => {
  const sealed = { encrypted_content: 'opaque-bytes', id: 'rs_1' };
  const memory = createTaskMemory();
  memory.append(user('go'));
  memory.append(reasoning(sealed));
  memory.append(call('c1'));
  memory.append(result('c1', 'done'));

  const kept = memory.forModel(10_000).find((item) => item.kind === 'reasoning');
  assert.ok(kept?.kind === 'reasoning');
  assert.equal(kept.sealed, sealed);
  assert.deepEqual(sealed, { encrypted_content: 'opaque-bytes', id: 'rs_1' });
});

test('forModel returns everything when it fits', () => {
  const items = [user('find a laptop'), call('c1'), result('c1', 'a page'), says('Here it is.')];
  assert.deepEqual(createTaskMemory(items).forModel(10_000), items);
});

test('forModel keeps the newest steps that fit and drops the oldest', () => {
  const memory = createTaskMemory([
    user(`first request ${LONG}`),
    call('c1'),
    result('c1', `old page ${LONG}`),
    call('c2'),
    result('c2', `new page ${LONG}`),
  ]);
  assert.deepEqual(memory.forModel(200), [call('c2'), result('c2', `new page ${LONG}`)]);
});

test('forModel never sends a tool result without its call, or a call without its reasoning', () => {
  const older = [reasoning({ blob: LONG }), call('c1'), result('c1', 'short')];
  const newest = [reasoning({ blob: 'r2' }), call('c2'), result('c2', 'short')];
  const memory = createTaskMemory([user('go'), ...older, ...newest]);
  // Room for the newest step and for the older call and result, but not for the older reasoning.
  assert.deepEqual(memory.forModel(150), newest);
});

test('several tool calls made in one reply stay together with all their results', () => {
  const step = [says('checking both'), call('a'), call('b'), result('a', `page a ${LONG}`), result('b', 'page b')];
  const memory = createTaskMemory([user(`go ${LONG}`), ...step]);
  assert.deepEqual(memory.forModel(250), step);
});

test('the summary comes first and stands in for everything before it', () => {
  const memory = createTaskMemory([
    user('find three films'),
    call('c1'),
    result('c1', 'a page'),
    summary('The person wants three films. Dune is found.', 3),
    call('c2'),
    result('c2', `second page ${LONG}`),
    user('also check the 3pm showing'),
    call('c3'),
    result('c3', 'third page'),
  ]);
  assert.deepEqual(memory.forModel(10_000), [
    summary('The person wants three films. Dune is found.', 3),
    call('c2'),
    result('c2', `second page ${LONG}`),
    user('also check the 3pm showing'),
    call('c3'),
    result('c3', 'third page'),
  ]);
  assert.deepEqual(memory.forModel(100), [
    summary('The person wants three films. Dune is found.', 3),
    user('also check the 3pm showing'),
    call('c3'),
    result('c3', 'third page'),
  ]);
});

test('the newest step is kept even when it alone is over the limit', () => {
  const memory = createTaskMemory([user('go'), call('c1'), result('c1', LONG.repeat(10))]);
  assert.deepEqual(memory.forModel(50), [call('c1'), result('c1', LONG.repeat(10))]);
});

test('compact replaces the items with what the model returns', async () => {
  const memory = createTaskMemory([user('find a laptop'), call('c1'), result('c1', LONG), says('Found one.')]);
  const seen: Item[][] = [];
  await memory.compact(
    modelThatCompacts(async (items) => {
      seen.push(items);
      return [summary('Laptop found.', 3), says('Found one.')];
    }),
  );
  assert.deepEqual(seen, [[user('find a laptop'), call('c1'), result('c1', LONG), says('Found one.')]]);
  assert.deepEqual(memory.items(), [summary('Laptop found.', 3), says('Found one.')]);
  assert.deepEqual(memory.forModel(10_000), [summary('Laptop found.', 3), says('Found one.')]);
});

test('a message that arrives while the model compacts is kept, after the shorter items', async () => {
  const memory = createTaskMemory([user('find a laptop'), call('c1'), result('c1', LONG)]);
  let release = (): void => {};
  const working = new Promise<void>((resolve) => {
    release = resolve;
  });
  const compacting = memory.compact(
    modelThatCompacts(async () => {
      await working;
      return [summary('Looking for a laptop.', 3)];
    }),
  );
  memory.append(user('make it under $500'));
  release();
  await compacting;
  assert.deepEqual(memory.items(), [summary('Looking for a laptop.', 3), user('make it under $500')]);
});

test('a compaction that fails leaves the items as they were', async () => {
  const items = [user('find a laptop'), call('c1'), result('c1', 'a page')];
  const memory = createTaskMemory(items);
  await assert.rejects(
    memory.compact(
      modelThatCompacts(async () => {
        throw new Error('the model is down');
      }),
    ),
    /the model is down/,
  );
  assert.deepEqual(memory.items(), items);
});
