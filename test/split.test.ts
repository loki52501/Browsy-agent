import test from 'node:test';
import assert from 'node:assert/strict';
import { BrowsyAgent } from '../src/agent/agent.ts';
import type { Channel, Judge, ModelChoice, ModelReply, ModelRequest, TaskId } from '../src/contracts.ts';
import { createGateway } from '../src/gateway.ts';
import { modelJudge } from '../src/models/router.ts';
import { createRunner } from '../src/runner.ts';
import { openStore } from '../src/store.ts';
import { say, scripted as scriptedModel, spec } from './agentKit.ts';

const choice: ModelChoice = { endpoint: 'fake', model: 'm1' };
const endpoints = () => [{ name: 'fake', kind: 'openai' as const, contextTokens: 50_000 }];

test('one message with three tasks becomes three tasks; two agents start at once and the third waits its turn', async () => {
  const store = openStore({ defaults: { lead: choice, judge: choice } });
  const started: string[] = [];
  const gates: (() => void)[] = [];
  // Each task's agent starts its one model call and holds it until the test lets it answer.
  const agent = (task: { request: string }) =>
    new BrowsyAgent(
      spec({
        model: scriptedModel([
          async () => {
            started.push(task.request);
            await new Promise<void>((resolve) => gates.push(resolve));
            return say('done: ' + task.request);
          },
        ]),
      }),
    );
  const runner = createRunner({ store, browser: { name: 'none', open: () => Promise.reject(new Error('unused')) }, agent, maxConcurrent: 2 });
  const sent: string[] = [];
  let messageId = 100;
  const channel: Channel = {
    async run() {},
    async send(_to, text) {
      sent.push(text);
      return { messageId: messageId++ };
    },
    async openThread() {
      return undefined;
    },
  };
  const judge: Judge = {
    async whichTask() {
      return { confidence: 0.99 };
    },
    async nameTask(request) {
      return request.split(' ').slice(0, 2).join(' ');
    },
    async splitTasks() {
      return ['book a table at Lucas', 'find the cheapest flight to Goa', 'check the laptop price'];
    },
  };
  let n = 0;
  const gateway = createGateway({ store, channel, control: runner, judge, router: { endpoints }, newId: () => `t${++n}` as TaskId });

  await gateway.handle({ channel: { kind: 'telegram', chatId: 7 }, messageId: 1, text: 'book a table at Lucas, find the cheapest flight to Goa and check the laptop price' });

  await new Promise((resolve) => setTimeout(resolve, 10));
  const statuses = () => [...store.state().tasks.values()].map((task) => task.status);
  assert.equal(store.state().tasks.size, 3);
  assert.deepEqual(started, ['book a table at Lucas', 'find the cheapest flight to Goa']);
  assert.deepEqual(statuses(), ['running', 'running', 'queued']);

  gates[0]?.();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(started[2], 'check the laptop price');
  gates[1]?.();
  gates[2]?.();
  await runner.idle();
  assert.deepEqual(statuses(), ['done', 'done', 'done']);
  gateway.dispose();
});

const scripted = (args: Record<string, unknown> | undefined) => async (_req: ModelRequest): Promise<ModelReply> => ({
  text: '',
  calls: args ? [{ id: 'c1', name: 'split_tasks', args }] : [],
  usage: { input: 1, output: 1 },
  stop: 'tool',
});

test('splitTasks: several tasks come back as a list', async () => {
  assert.deepEqual(await modelJudge(scripted({ tasks: ['a b', ' c d '] })).splitTasks('a b and c d'), ['a b', 'c d']);
});

test('splitTasks: one task, a malformed reply or a failed call keep the message whole', async () => {
  assert.deepEqual(await modelJudge(scripted({ tasks: ['only one'] })).splitTasks('whole message'), ['whole message']);
  assert.deepEqual(await modelJudge(scripted({ tasks: 'nope' })).splitTasks('whole message'), ['whole message']);
  assert.deepEqual(await modelJudge(scripted(undefined)).splitTasks('whole message'), ['whole message']);
  assert.deepEqual(await modelJudge(async () => Promise.reject(new Error('down'))).splitTasks('whole message'), ['whole message']);
});
