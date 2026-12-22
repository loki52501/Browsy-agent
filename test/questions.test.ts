// Questions to the person and the queue: only a reply approves a stop, a message that is not an
// answer steers and leaves the question open, a parked worker keeps its browser, questions show in the
// order asked, and the limits on tasks and browsers at once.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BrowsyAgent } from '../src/agent/agent.ts';
import type { BrowserProvider, BrowserSession, Channel, Event, Judge, Model, ModelChoice, Task, TaskId, ToolResult } from '../src/contracts.ts';
import { createGateway } from '../src/gateway.ts';
import { limitBrowsers } from '../src/browser/limit.ts';
import { resolve } from '../src/resolver.ts';
import { createRunner } from '../src/runner.ts';
import { openLimitBook } from '../src/settings/limits.ts';
import { openStore } from '../src/store.ts';
import { call, fakeBrowser, gate, outputs, say, scripted, scriptedBy, spec, tool, userTexts } from './agentKit.ts';

const choice: ModelChoice = { endpoint: 'fake', model: 'm1' };
const noBrowser: BrowserProvider = { name: 'none', open: () => Promise.reject(new Error('not used')) };
const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

function setup(agent: (task: Task) => BrowsyAgent, opts: { maxConcurrent?: number; browser?: BrowserProvider } = {}) {
  const store = openStore({ defaults: { lead: choice, judge: choice } });
  const runner = createRunner({ store, browser: opts.browser ?? fakeBrowser().provider, agent, ...(opts.maxConcurrent ? { maxConcurrent: opts.maxConcurrent } : {}) });
  const create = (id: string) => {
    const taskId = id as TaskId;
    store.append({ type: 'task.created', taskId, title: id, request: 'do ' + id, channel: { kind: 'telegram', chatId: 1 }, model: choice });
    return taskId;
  };
  const task = (id: TaskId) => store.state().tasks.get(id);
  const until = async (check: () => boolean, what: string) => {
    for (let i = 0; !check(); i++) {
      assert.ok(i < 500, `never: ${what}`);
      await tick(2);
    }
  };
  const events = (id: TaskId, type: Event['type']) => store.events({ taskId: id }).filter((e) => e.type === type);
  return { store, runner, create, task, until, events };
}

const worker = (model: Model, tools = [tool('look')], deps: ConstructorParameters<typeof BrowsyAgent>[1] = {}) => new BrowsyAgent(spec({ model, tools }), deps);

/** A pay tool that stops for a yes, and records each time it really pays. */
function payTool(paid: string[]) {
  return tool(
    'pay',
    (_args, ctx): ToolResult => {
      if (ctx.approved !== 'pay-1') return { kind: 'needs_you', reason: 'paying', question: 'Pay $12?', actionId: 'pay-1' };
      paid.push(ctx.approved);
      return { kind: 'ok', output: 'paid' };
    },
    { family: 'browser' },
  );
}
const payer = (paid: string[]) => worker(scripted([() => call('pay'), (req) => say(outputs(req).at(-1) ?? '')]), [payTool(paid)]);
const asker = (question = 'How many people?') =>
  worker(scripted([() => call('ask'), (req) => say(`${outputs(req).at(-1) ?? ''} | ${userTexts(req).slice(1).join(' / ')}`)]), [tool('ask', (): ToolResult => ({ kind: 'needs_you', reason: 'question', question, actionId: `ask:${question}` }))]);

// ---------- 16: only a direct reply approves a stop ----------

test('with one question open, a plain yes approves the stop; with two tasks open it is asked again and only a reply pays', async () => {
  const paid: string[] = [];
  const { runner, create, task, until, events } = setup(() => payer(paid));
  const id = create('a');
  runner.start(id);
  await until(() => task(id)?.status === 'waiting_user', 'waiting');
  runner.deliver(id, 'yes');
  await runner.idle();
  assert.deepEqual(paid, ['pay-1'], 'one open task, one question: a plain yes is that yes');

  const two: string[] = [];
  const other = setup(() => payer(two));
  const [x, y] = [other.create('x'), other.create('y')];
  other.runner.start(x);
  other.runner.start(y);
  await other.until(() => other.task(x)?.status === 'waiting_user' && other.task(y)?.status === 'waiting_user', 'both waiting');
  other.runner.deliver(x, 'yes');
  await tick();
  assert.deepEqual(two, [], 'two open tasks: a yes that is not a reply pays nothing');
  assert.deepEqual(other.events(x, 'task.asked').at(-1), { ...other.events(x, 'task.asked').at(-1), question: 'Pay $12?', replyToApprove: true });
  other.runner.deliver(x, 'yes', { direct: true });
  await other.until(() => two.length === 1, 'paid after the reply');
  void events;
});

test('the resolver never lets the judge place a bare yes when two tasks are open, even a confident judge', async () => {
  const store = openStore({ defaults: { lead: choice, judge: choice } });
  for (const id of ['a', 'b']) store.append({ type: 'task.created', taskId: id as TaskId, title: id, request: id, channel: { kind: 'telegram', chatId: 1 }, model: choice });
  const judge: Judge = { whichTask: async () => ({ taskId: 'a' as TaskId, confidence: 0.99 }), nameTask: async () => 'x', splitTasks: async (t) => [t] };
  const said = (text: string) => resolve({ channel: { kind: 'telegram', chatId: 1 }, messageId: 9, text }, store.state(), judge);
  for (const bare of ['yes', 'Yes, go ahead', 'no', 'ok']) assert.equal((await said(bare)).kind, 'ask', bare);
  assert.deepEqual(await said('the cheaper flight please, with a window seat'), { kind: 'existing', taskId: 'a' });
});

test('two open tasks each waiting on a yes, a bare yes sent: asked which task, nothing approved', async () => {
  const paid: string[] = [];
  const { store, runner, until } = setup(() => payer(paid));
  const sent: string[] = [];
  let messageId = 100;
  const channel: Channel = { async run() {}, async send(_to, text) { sent.push(text); return { messageId: messageId++ }; }, async openThread() { return undefined; } };
  // A judge sure of itself: a new request is new, and a yes is for the first task.
  const judge: Judge = { whichTask: async (text, open) => ({ ...(text === 'yes' ? { taskId: open[0]?.id } : {}), confidence: 0.99 }), nameTask: async (r) => r, splitTasks: async (t) => [t] };
  let n = 0;
  const gateway = createGateway({ store, channel, control: runner, judge, router: { endpoints: () => [] }, newId: () => `t${++n}` as TaskId });
  const inbound = (text: string) => ({ channel: { kind: 'telegram' as const, chatId: 7 }, messageId: messageId++, text });
  await gateway.handle(inbound('buy the red shoes'));
  await gateway.handle(inbound('buy the blue hat'));
  const waiting = () => [...store.state().tasks.values()].filter((t) => t.status === 'waiting_user').length;
  await until(() => waiting() === 2, 'both tasks waiting on a yes');
  await gateway.handle(inbound('yes'));
  await tick();
  assert.deepEqual(paid, []);
  assert.equal(waiting(), 2);
  assert.match(sent.at(-1) ?? '', /^Which task is this for\? "yes"/);
  for (const id of ['t1', 't2']) runner.stop(id as TaskId);
  await runner.idle();
  gateway.dispose();
});

// ---------- 17: a message that is not an answer steers and leaves the question open ----------

test('a direct reply to a stop that is not a yes or a no steers the task and leaves the stop open; a direct no rejects', async () => {
  const paid: string[] = [];
  const model = scripted([() => call('pay'), (req) => say(`${outputs(req).at(-1)} | ${userTexts(req).slice(1).join(' / ')}`)]);
  const { runner, create, task, until, events } = setup(() => worker(model, [payTool(paid)]));
  const id = create('a');
  runner.start(id);
  await until(() => task(id)?.status === 'waiting_user', 'waiting');
  runner.deliver(id, 'use the card ending 42', { direct: true });
  runner.deliver(id, 'yes but use the other card', { direct: true });
  await tick();
  assert.deepEqual(paid, [], 'a steering message never approves');
  assert.equal(events(id, 'task.steered').length, 2);
  assert.equal(task(id)?.status, 'waiting_user');
  runner.deliver(id, 'no, too expensive', { direct: true });
  await runner.idle();
  assert.deepEqual(paid, []);
  assert.equal(task(id)?.answer, 'rejected: The person said no: no, too expensive. Nothing was done. | use the card ending 42 / yes but use the other card');
});

test('a message that is not a direct reply steers an ask_user question unless it is a short answer and the task is the only one open', async () => {
  const { runner, create, task, until, events } = setup((t) => (t.id === 'b' ? worker(scripted([() => gate().promise.then(() => say('never'))])) : asker()));
  const a = create('a');
  runner.start(a);
  await until(() => task(a)?.status === 'waiting_user', 'waiting');
  runner.deliver(a, 'actually, search for hotels in Rome instead of flights');
  await tick();
  assert.equal(events(a, 'task.steered').length, 1, 'a long message is not an answer');
  const b = create('b');
  runner.start(b);
  runner.deliver(a, 'three');
  await tick();
  assert.equal(events(a, 'task.steered').length, 2, 'with two tasks open a short message is not taken as the answer');
  runner.stop(b);
  await until(() => task(b)?.status === 'stopped', 'b stopped');
  runner.deliver(a, 'three');
  await runner.idle();
  assert.equal(task(a)?.answer, 'The person replied: three | actually, search for hotels in Rome instead of flights / three');
});

test('steering reaches an orchestrator in a team wait while its worker\'s question stays open', async () => {
  const ask = tool('ask', (): ToolResult => ({ kind: 'needs_you', reason: 'question', question: 'Aisle or window?', actionId: 'seat' }));
  const model = scriptedBy({
    'do a': [
      () => call('team', { action: 'start', agent: 'worker', name: 'seats', task: 'pick a seat' }),
      () => call('team', { action: 'wait' }),
      () => call('team', { action: 'wait' }),
      (req) => say(`${userTexts(req).at(-1)} | ${outputs(req).at(-2)?.split('\n')[0]} | ${outputs(req).at(-1)}`),
    ],
    'pick a seat': [() => call('ask'), (req) => say(`Picked: ${outputs(req).at(-1)}`)],
  });
  const { runner, create, task, until, events, store } = setup(() => new BrowsyAgent(spec({ name: 'orchestrator', level: 'orchestrator', team: { on: true, atOnce: 2 }, model }), { members: [worker(model, [ask])] }));
  const id = create('a');
  runner.start(id);
  await until(() => task(id)?.status === 'waiting_user', 'waiting');
  runner.deliver(id, 'also look at the return flight please, same day');
  await until(() => store.events({ taskId: id }).some((e) => e.type === 'step.tool' && e.agent === '/a' && e.tool === 'team' && e.step === 2), 'the wait ended');
  assert.equal(events(id, 'task.steered').length, 1);
  assert.equal(task(id)?.status, 'waiting_user', 'the worker\'s question is still open');
  runner.deliver(id, 'window', { direct: true });
  await runner.idle();
  assert.equal(task(id)?.answer, 'also look at the return flight please, same day | A new message for you arrived, so the wait ended early. | /a/seats [done] Picked: The person replied: window');
});

// ---------- 18: a parked worker keeps its browser ----------

test('a worker waiting for a yes keeps its browser alive with a look now and then', async () => {
  const paid: string[] = [];
  const browser = fakeBrowser();
  const { runner, create, task, until } = setup(() => worker(scripted([() => call('pay'), () => say('ok')]), [payTool(paid)], { keepAliveMs: 5 }), { browser: browser.provider });
  const id = create('a');
  runner.start(id);
  await until(() => task(id)?.status === 'waiting_user', 'waiting');
  const before = browser.state.observed;
  await tick(40);
  assert.ok(browser.state.observed >= before + 3, `looked ${browser.state.observed - before} times`);
  runner.deliver(id, 'yes', { direct: true });
  await runner.idle();
  assert.deepEqual(paid, ['pay-1']);
});

test('a browser that closes while its worker waits is told to the person, and the yes then pays nothing on it', async () => {
  const paid: string[] = [];
  let opened = 0;
  let alive = true;
  const provider: BrowserProvider = {
    name: 'fake',
    async open(): Promise<BrowserSession> {
      const n = ++opened;
      return {
        async observe() {
          if (n === 1 && !alive) throw new Error('session closed');
          return { url: 'https://shop.test/', title: 'Shop', text: 'Welcome', elements: [], fp: 'x', tabCount: 1, scrollY: 0 };
        },
        async act() {
          return { ok: true };
        },
        async close() {},
      };
    },
  };
  const model = scripted([() => call('pay'), (req) => say(outputs(req).at(-1) ?? '')]);
  const { runner, create, task, until, events } = setup(() => worker(model, [payTool(paid)], { keepAliveMs: 5 }), { browser: provider });
  const id = create('a');
  runner.start(id);
  await until(() => task(id)?.status === 'waiting_user', 'waiting');
  alive = false;
  await until(() => events(id, 'browser.gone').length === 1, 'the person is told');
  runner.deliver(id, 'yes', { direct: true });
  await runner.idle();
  assert.deepEqual(paid, [], 'no pay step on a gone browser');
  assert.equal(opened, 2, 'a new browser was opened for the redo');
  assert.match(task(id)?.answer ?? '', /^browser_closed: The browser closed while you waited for the person/);
});

// ---------- 19: questions in the order asked ----------

test('waiting questions are shown in the order they were asked, not the order of the tree', async () => {
  const later = gate();
  const model = scriptedBy({
    'do a': [() => call('team', { action: 'start', agent: 'worker', name: 'first', task: 'first job' }), () => call('team', { action: 'start', agent: 'worker', name: 'second', task: 'second job' }), () => call('team', { action: 'wait', until: 'all' }), () => say('done')],
    'first job': [() => later.promise.then(() => call('ask', { q: 'From the first worker?' })), () => say('ok')],
    'second job': [() => call('ask', { q: 'From the second worker?' }), () => say('ok')],
  });
  const ask = tool('ask', (args): ToolResult => ({ kind: 'needs_you', reason: 'question', question: String(args.q), actionId: String(args.q) }));
  const { runner, create, task, until, events } = setup(() => new BrowsyAgent(spec({ name: 'orchestrator', level: 'orchestrator', team: { on: true, atOnce: 2 }, model }), { members: [worker(model, [ask])] }));
  const id = create('a');
  runner.start(id);
  await until(() => task(id)?.pendingQuestion === 'From the second worker?', 'the second asks');
  later.open();
  await tick(20);
  runner.deliver(id, 'aisle', { direct: true });
  await until(() => events(id, 'task.asked').length === 2, 'the next question');
  assert.deepEqual(events(id, 'task.asked').map((e) => (e.type === 'task.asked' ? e.question : '')), ['From the second worker?', 'From the first worker?']);
  runner.deliver(id, 'window', { direct: true });
  await runner.idle();
  assert.equal(task(id)?.status, 'done');
});

// ---------- 20 and 30: tasks at once ----------

test('a request that must queue behind tasks waiting on the person says so, naming them', async () => {
  const sent: string[] = [];
  const store = openStore({ defaults: { lead: choice, judge: choice } });
  const runner = createRunner({ store, browser: noBrowser, agent: () => asker(), maxConcurrent: 1 });
  const channel: Channel = { async run() {}, async send(_to, text) { sent.push(text); return { messageId: sent.length }; }, async openThread() { return undefined; } };
  let n = 0;
  const names = ['Flights to Rome', 'Hotel in Rome'];
  const judge: Judge = { whichTask: async () => ({ confidence: 1 }), nameTask: async () => names[n] ?? 'x', splitTasks: async (t) => [t] };
  const gateway = createGateway({ store, channel, control: runner, judge, router: { endpoints: () => [] }, newId: () => `t${++n}` as TaskId });
  await gateway.handle({ channel: { kind: 'telegram', chatId: 3 }, messageId: 1, text: 'find flights to Rome' });
  for (let i = 0; store.state().tasks.get('t1' as TaskId)?.status !== 'waiting_user'; i++) await tick(2);
  await gateway.handle({ channel: { kind: 'telegram', chatId: 3 }, messageId: 2, text: 'and a hotel there' });
  await tick();
  assert.deepEqual(store.events({ taskId: 't2' as TaskId }).flatMap((e) => (e.type === 'task.queued' ? [e.waitingOn] : [])), [['t1']]);
  assert.ok(sent.some((text) => text.includes('Queued: Flights to Rome is waiting for your answer')), sent.join('\n---\n'));
  for (const id of ['t1', 't2']) runner.stop(id as TaskId);
  await runner.idle();
  gateway.dispose();
});

test('tasks at once and browsers at once default from the env and are saved like the other settings', () => {
  const dir = mkdtempSync(join(tmpdir(), 'limits-'));
  const file = join(dir, 'limits.json');
  const book = openLimitBook({ file, env: { BROWSY_TASKS_AT_ONCE: '4' } });
  assert.deepEqual(book.current(), { tasksAtOnce: 4, browsersAtOnce: 6, notteProxies: false });
  book.set({ tasksAtOnce: 2, browsersAtOnce: 9 });
  assert.deepEqual(book.started, { tasksAtOnce: 4, browsersAtOnce: 6, notteProxies: false }, 'tasks at once applies from the next start');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { tasksAtOnce: 2, browsersAtOnce: 9 });
  assert.deepEqual(openLimitBook({ file, env: { BROWSY_TASKS_AT_ONCE: '4' } }).current(), { tasksAtOnce: 2, browsersAtOnce: 9, notteProxies: false });
  assert.throws(() => openLimitBook({ file: join(dir, 'none.json'), env: { BROWSY_BROWSERS_AT_ONCE: 'lots' } }), /BROWSY_BROWSERS_AT_ONCE/);
});

test('an orchestrator asking before any work has started gives its place to a queued task, and takes one again when answered', async () => {
  const hold = gate();
  const ask = tool('ask', (): ToolResult => ({ kind: 'needs_you', reason: 'question', question: 'Which city?', actionId: 'city' }));
  const orchestrator = (model: Model) => new BrowsyAgent(spec({ name: 'orchestrator', level: 'orchestrator', tools: [ask], team: { on: true, atOnce: 1 }, model }));
  const { runner, create, task, until, events } = setup(
    (t) => (t.id === 'a' ? orchestrator(scripted([() => call('ask'), (req) => say(outputs(req).at(-1) ?? '')])) : worker(scripted([() => hold.promise.then(() => say('b done'))]))),
    { maxConcurrent: 1 },
  );
  const [a, b] = [create('a'), create('b')];
  runner.start(a);
  runner.start(b);
  await until(() => task(b)?.status === 'running', 'the queued task starts while a waits on the person');
  assert.equal(task(a)?.status, 'waiting_user');
  runner.deliver(a, 'Rome', { direct: true });
  await tick();
  assert.equal(events(a, 'task.queued').length, 1, 'no place is free, so the answered task waits in the queue');
  assert.notEqual(task(a)?.status, 'done');
  hold.open();
  await runner.idle();
  assert.deepEqual([task(a)?.answer, task(b)?.answer], ['The person replied: Rome', 'b done']);
});

// ---------- 21: browsers at once ----------

test('a browser over the limit waits its turn, first come first; an abort leaves the line and a failed open frees its place', async () => {
  const opened: string[] = [];
  let failNext = false;
  const inner: BrowserProvider = {
    name: 'fake',
    async open(_signal, opts) {
      if (failNext) {
        failNext = false;
        throw new Error('no capacity');
      }
      opened.push(opts?.label ?? '');
      return { async observe() { return { url: '', title: '', text: '', elements: [], fp: '', tabCount: 1, scrollY: 0 }; }, async act() { return { ok: true }; }, async close() {} };
    },
  };
  let limit = 1;
  const browsers = limitBrowsers(inner, () => limit);
  const first = await browsers.open(undefined, { label: 'a' });
  const gone = new AbortController();
  const aborted = browsers.open(gone.signal, { label: 'aborted' });
  const second = browsers.open(undefined, { label: 'b' });
  const third = browsers.open(undefined, { label: 'c' });
  await tick();
  assert.deepEqual(opened, ['a']);
  gone.abort(new Error('stopped'));
  await assert.rejects(aborted, /stopped/);
  failNext = true;
  await first.close();
  await assert.rejects(second, /no capacity/);
  await tick();
  assert.deepEqual(opened, ['a', 'c'], 'the failed open freed its place for the next in line');
  await (await third).close();
  await first.close();
  limit = 2;
  const [x, y] = await Promise.all([browsers.open(undefined, { label: 'x' }), browsers.open(undefined, { label: 'y' })]);
  assert.deepEqual(opened.slice(-2), ['x', 'y']);
  await Promise.all([x.close(), y.close()]);
});
