// The runner on real agents: each task is one BrowsyAgent session with a scripted model, and the
// event log says what the session did.
import test from 'node:test';
import assert from 'node:assert/strict';
import { BrowsyAgent } from '../src/agent/agent.ts';
import type { BrowserProvider, Item, Model, ModelChoice, Task, TaskId, ToolResult } from '../src/contracts.ts';
import { createRunner } from '../src/runner.ts';
import { openStore } from '../src/store.ts';
import { call, gate, outputs, say, scripted, scriptedBy, spec, tool, userTexts } from './agentKit.ts';

const choice: ModelChoice = { endpoint: 'fake', model: 'm1' };
const browser: BrowserProvider = { name: 'none', open: () => Promise.reject(new Error('not used')) };

function setup(agent: (task: Task) => BrowsyAgent, opts: { maxConcurrent?: number; onItem?: (task: Task, session: string, item: Item) => void; computer?: Parameters<typeof createRunner>[0]['computer'] } = {}) {
  const store = openStore({ defaults: { lead: choice, judge: choice } });
  const runner = createRunner({ store, browser, agent, ...opts });
  const create = (id: string) => {
    const taskId = id as TaskId;
    store.append({ type: 'task.created', taskId, title: id, request: 'do ' + id, channel: { kind: 'telegram', chatId: 1 }, model: choice });
    return taskId;
  };
  const task = (id: TaskId) => store.state().tasks.get(id);
  const until = async (id: TaskId, status: Task['status']) => {
    for (let i = 0; task(id)?.status !== status; i++) {
      assert.ok(i < 500, `task ${id} never became ${status}; it is ${task(id)?.status}`);
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  };
  return { store, runner, create, task, until };
}

const worker = (model: Model, tools = [tool('look')]) => new BrowsyAgent(spec({ model, tools }));
const question = (text: string): ToolResult => ({ kind: 'needs_you', reason: 'question', question: text, actionId: `ask:${text}` });

test('a finished session is recorded as done with its answer', async () => {
  const { runner, create, task } = setup(() => worker(scripted([() => say('42')])));
  const id = create('a');
  runner.start(id);
  await runner.idle();
  assert.deepEqual([task(id)?.status, task(id)?.answer], ['done', '42']);
});

test('a session whose model breaks, and an agent that cannot be built, are recorded as failed', async () => {
  const broken = setup(() => worker(scripted([() => Promise.reject(new Error('boom'))])));
  const a = broken.create('a');
  broken.runner.start(a);
  await broken.runner.idle();
  assert.equal(broken.task(a)?.status, 'failed');
  assert.match(broken.task(a)?.error ?? '', /boom/);

  const unbuilt = setup(() => {
    throw new Error('no such model');
  });
  const b = unbuilt.create('b');
  unbuilt.runner.start(b);
  await unbuilt.runner.idle();
  assert.deepEqual([unbuilt.task(b)?.status, unbuilt.task(b)?.error], ['failed', 'no such model']);
});

test('each tool call is a step in the event log, named by the agent that made it', async () => {
  const look = tool('look', () => ({ kind: 'ok', output: 'a red door' }));
  const fail = tool('fail', (): ToolResult => ({ kind: 'error', errorClass: 'stale_ref', message: 'e9 is gone' }));
  const { runner, create, task, store } = setup(() => worker(scripted([() => call('look', { at: 'door' }), () => call('fail'), () => say('done')]), [look, fail]));
  const id = create('a');
  runner.start(id);
  await runner.idle();
  const steps = store.events({ taskId: id }).flatMap((e) => (e.type === 'step.tool' ? [[e.step, e.agent, e.tool, e.args, e.ok, e.output]] : []));
  assert.deepEqual(steps, [
    [1, '/a', 'look', { at: 'door' }, true, 'a red door'],
    [2, '/a', 'fail', {}, false, 'stale_ref: e9 is gone'],
  ]);
  assert.equal(task(id)?.steps, 2);
});

test('a message delivered while the agent works steers it: the model reads it at its next call', async () => {
  const { runner, create, task } = setup(() => worker(scripted([(req) => say(userTexts(req).join(' | '))])));
  const id = create('a');
  runner.start(id);
  runner.deliver(id, 'three people');
  await runner.idle();
  assert.equal(task(id)?.answer, 'do a | three people');
});

test('a question from the agent is asked through the task, and the reply is its answer', async () => {
  const ask = tool('ask', () => question('How many people?'));
  const { runner, create, task, until } = setup(() => worker(scripted([() => call('ask'), (req) => say(outputs(req).at(-1) ?? '')]), [ask]));
  const id = create('a');
  runner.start(id);
  await until(id, 'waiting_user');
  assert.equal(task(id)?.pendingQuestion, 'How many people?');
  runner.deliver(id, 'three people');
  await runner.idle();
  assert.equal(task(id)?.answer, 'The person replied: three people');
});

test('a worker\'s question comes up through the orchestrator\'s task, and the reply goes back to that worker', async () => {
  const ask = tool('ask', () => question('Aisle or window?'));
  const model = scriptedBy({
    'do a': [() => call('team', { action: 'start', agent: 'worker', name: 'seats', task: 'pick a seat' }), () => call('team', { action: 'wait' }), (req) => say(outputs(req).at(-1) ?? '')],
    'pick a seat': [() => call('ask'), (req) => say(`Picked: ${outputs(req).at(-1)}`)],
  });
  const seen: string[] = [];
  const { runner, create, task, until, store } = setup(
    () => new BrowsyAgent(spec({ name: 'orchestrator', level: 'orchestrator', team: { on: true, atOnce: 2 }, model }), { members: [worker(model, [ask])] }),
    { onItem: (_task, _session, item) => void (item.kind === 'tool_call' && seen.push(item.name)) },
  );
  const id = create('a');
  runner.start(id);
  await until(id, 'waiting_user');
  assert.equal(task(id)?.pendingQuestion, 'Aisle or window?');
  runner.deliver(id, 'window');
  await runner.idle();
  assert.equal(task(id)?.answer, '/a/seats [done] Picked: The person replied: window');
  assert.deepEqual(seen.sort(), ['ask', 'team', 'team'], 'every item of every session is handed on');
  const steps = store.events({ taskId: id }).flatMap((e) => (e.type === 'step.tool' ? [`${e.agent} ${e.tool}`] : []));
  assert.deepEqual(steps, ['/a team', '/a/seats ask', '/a team'], 'a step is logged when its call is answered');
});

test('an action that stops for the person runs only after a yes replying to it; a no replying to it is a no the model reads', async () => {
  const paid: (string | undefined)[] = [];
  const pay = () =>
    tool('pay', (_args, ctx): ToolResult => {
      if (ctx.approved !== 'pay-1') return { kind: 'needs_you', reason: 'paying', question: 'Pay $12?', actionId: 'pay-1' };
      paid.push(ctx.approved);
      return { kind: 'ok', output: 'paid' };
    });
  const { runner, create, task, until } = setup(() => worker(scripted([() => call('pay'), (req) => say(outputs(req).at(-1) ?? '')]), [pay()]));

  const no = create('no');
  runner.start(no);
  await until(no, 'waiting_user');
  assert.equal(task(no)?.pendingQuestion, 'Pay $12?');
  runner.deliver(no, 'not today', { direct: true });
  await runner.idle();
  assert.match(task(no)?.answer ?? '', /^rejected: The person said no: not today/);
  assert.deepEqual(paid, []);

  const yes = create('yes');
  runner.start(yes);
  await until(yes, 'waiting_user');
  runner.deliver(yes, 'Yes, go ahead', { direct: true });
  await runner.idle();
  assert.equal(task(yes)?.answer, 'paid');
  assert.deepEqual(paid, ['pay-1']);
});

test('stop ends a running task at once and records it as stopped', async () => {
  const hang = gate();
  const { runner, create, task, until } = setup(() => worker(scripted([() => hang.promise.then(() => say('never'))])));
  const id = create('a');
  runner.start(id);
  await until(id, 'running');
  runner.stop(id);
  await runner.idle();
  assert.equal(task(id)?.status, 'stopped');
  hang.open();
});

test('starting the same task twice runs it once', async () => {
  let runs = 0;
  const { runner, create } = setup(() => worker(scripted([() => (runs++, say('ok'))])));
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
  const { runner, create, task } = setup(
    (t) =>
      worker(
        scripted([
          async () => {
            order.push(t.id);
            await new Promise<void>((resolve) => gates.set(t.id, resolve));
            return say('ok');
          },
        ]),
      ),
    { maxConcurrent: 1 },
  );
  const [a, b, c] = [create('a'), create('b'), create('c')];
  runner.start(a);
  runner.start(b);
  runner.start(c);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(order, ['a']);
  assert.deepEqual([task(b)?.status, task(c)?.status], ['queued', 'queued']);
  runner.stop(b);
  assert.equal(task(b)?.status, 'stopped');
  gates.get('a')?.();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(order, ['a', 'c']);
  gates.get('c')?.();
  await runner.idle();
  assert.equal(task(c)?.status, 'done');
});

test('a running session can be found by its id, and not once its task has ended', async () => {
  const hang = gate();
  const sessions: string[] = [];
  const { runner, create, until } = setup(() => worker(scripted([() => call('look'), () => hang.promise.then(() => say('ok'))])), { onItem: (_task, session) => void sessions.push(session) });
  const id = create('a');
  runner.start(id);
  await until(id, 'running');
  for (let i = 0; sessions.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 2));
  const found = runner.session(sessions[0] as never);
  assert.deepEqual([found?.path, found?.status()], ['/a', 'working']);
  hang.open();
  await runner.idle();
  assert.equal(runner.session(sessions[0] as never), undefined);
});

test('recover stops tasks left open by an earlier process, and never runs them again', () => {
  const { runner, create, task } = setup(() => worker(scripted([() => say('ok')])));
  const id = create('a');
  runner.recover();
  assert.equal(task(id)?.status, 'stopped');
});

test("a stopped task's computer is closed with it, as when the service stops", async () => {
  const closed: string[] = [];
  const blocked = tool('hang', (_args, ctx) => new Promise((_resolve, reject) => ctx.signal.addEventListener('abort', () => reject(new Error('stopped')))));
  const computer = (task: Task) => ({ access: { get: () => Promise.reject(new Error('unused')) }, close: async () => void closed.push(task.id) });
  const { runner, create, until } = setup(() => worker(scripted([() => call('hang')]), [blocked]), { computer });
  const id = create('a');
  runner.start(id);
  await until(id, 'running');
  await new Promise((resolve) => setTimeout(resolve, 20));
  runner.stop(id);
  await runner.idle();
  await until(id, 'stopped');
  assert.deepEqual(closed, ['a']);
});


test("a request's tools run for the request's own chat", async () => {
  const seen: (number | undefined)[] = [];
  const look = tool('look', (_args, ctx) => {
    seen.push(ctx.chatId);
    return { kind: 'ok', output: 'seen' };
  });
  const { runner, create } = setup(() => worker(scripted([() => call('look'), () => say('ok')]), [look]));
  const id = create('a');
  runner.start(id);
  await runner.idle();
  assert.deepEqual(seen, [1]);
});
