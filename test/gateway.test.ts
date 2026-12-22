import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGateway } from '../src/gateway.ts';
import { openStore } from '../src/store.ts';
import type { Channel, ChannelRef, EventStore, Inbound, Judge, ModelChoice, Role, TaskControl, TaskId } from '../src/contracts.ts';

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
const CHAT = 5;

type Sent = { to: ChannelRef; text: string; replyTo?: number; messageId: number };

function fakeChannel(opts: { thread?: number; failSends?: number } = {}) {
  const sent: Sent[] = [];
  let nextId = 1000;
  let failures = opts.failSends ?? 0;
  const channel: Channel = {
    async run() {},
    async send(to, text, sendOpts) {
      if (failures > 0) {
        failures -= 1;
        throw new Error('telegram is down');
      }
      const messageId = nextId++;
      sent.push({ to, text, messageId, ...(sendOpts?.replyTo === undefined ? {} : { replyTo: sendOpts.replyTo }) });
      return { messageId };
    },
    async openThread() {
      return opts.thread;
    },
  };
  return { channel, sent };
}

function fakeControl() {
  const calls = { start: [] as TaskId[], deliver: [] as [TaskId, string][], stop: [] as TaskId[] };
  const control: TaskControl = {
    start: (id) => calls.start.push(id),
    deliver: (id, text) => calls.deliver.push([id, text]),
    stop: (id) => calls.stop.push(id),
  };
  return { control, calls };
}

/** `tasks` exist before the gateway starts, as if created in an earlier run. */
function setup(opts: { thread?: number; failSends?: number; judge?: Judge; tasks?: [string, string][]; noBrowser?: boolean } = {}) {
  const store = openStore({ defaults: DEFAULTS });
  for (const [id, title] of opts.tasks ?? []) addTask(store, id, title);
  // Each new task opens a browser at once, as browser work does, so it is announced as a task.
  if (!opts.noBrowser) store.subscribe((e) => void (e.type === 'task.created' && queueMicrotask(() => store.append({ type: 'browser.opened', taskId: e.taskId, provider: 'test' }))));
  const { channel, sent } = fakeChannel(opts);
  const { control, calls } = fakeControl();
  let n = 0;
  const gateway = createGateway({
    store,
    channel,
    control,
    router: ROUTER,
    newId: () => `t${++n}` as TaskId,
    ...(opts.judge ? { judge: opts.judge } : {}),
  });
  return { store, gateway, sent, calls };
}

let messageIds = 1;
function says(text: string, extra: { replyTo?: number; threadId?: number } = {}): Inbound {
  return {
    channel: { kind: 'telegram', chatId: CHAT, ...(extra.threadId === undefined ? {} : { threadId: extra.threadId }) },
    messageId: messageIds++,
    text,
    ...(extra.replyTo === undefined ? {} : { replyToMessageId: extra.replyTo }),
  };
}

async function until(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

function addTask(store: EventStore, taskId: string, title: string): TaskId {
  const id = taskId as TaskId;
  store.append({ type: 'task.created', taskId: id, title, request: title, channel: { kind: 'telegram', chatId: CHAT }, model: DEFAULTS.lead });
  store.append({ type: 'task.started', taskId: id });
  return id;
}

test('a first message starts a task, opens its thread and acknowledges it by name', async () => {
  const { store, gateway, sent, calls } = setup({ thread: 77 });
  const msg = says('find the cheapest laptop on shop.test please');
  await gateway.handle(msg);

  const task = store.state().tasks.get('t1' as TaskId);
  assert.equal(task?.title, '', 'with no judge to name it, no title rather than its first words');
  assert.equal(task?.request, 'find the cheapest laptop on shop.test please');
  assert.deepEqual(task?.model, DEFAULTS.lead);
  assert.deepEqual(task?.channel, { kind: 'telegram', chatId: CHAT, threadId: 77 });
  assert.deepEqual(calls.start, ['t1']);

  await until(() => store.state().sent.size === 1, 'the acknowledgment');
  const [ack] = sent;
  assert.ok(ack?.text.startsWith('New task:'), `one open task: no title line: ${ack?.text}`);
  assert.equal(ack?.replyTo, msg.messageId);
  assert.equal(store.state().sent.get(`${CHAT}:${ack?.messageId}`), 't1');
});

test('with a judge the new task gets the judge\'s name, and the lead model is fixed at creation', async () => {
  const judge: Judge = {
    async whichTask() {
      return { confidence: 0 };
    },
    async splitTasks(text: string) {
      return [text];
    },
    async nameTask() {
      return '  Cheapest   laptop ';
    },
  };
  const { store, gateway } = setup({ judge });
  store.append({ type: 'settings.model', role: 'lead', choice: { endpoint: 'openai', model: 'gpt-big' } });
  await gateway.handle(says('find the cheapest laptop'));
  const task = store.state().tasks.get('t1' as TaskId);
  assert.equal(task?.title, 'Cheapest laptop');
  assert.deepEqual(task?.model, { endpoint: 'openai', model: 'gpt-big' });
});

test('a reply to a task message steers that task', async () => {
  const { store, gateway, sent, calls } = setup();
  await gateway.handle(says('find the cheapest laptop'));
  await until(() => sent.length === 1, 'the acknowledgment');

  await gateway.handle(says('only 15 inch ones', { replyTo: sent[0]?.messageId }));
  assert.deepEqual(calls.deliver, [['t1', 'only 15 inch ones']]);
  assert.deepEqual(calls.start, ['t1']);
  assert.deepEqual(
    store.events({ taskId: 't1' as TaskId }).filter((e) => e.type === 'task.message').map((e) => e.type === 'task.message' && e.text),
    ['only 15 inch ones'],
  );
});

test('a reply to a finished task starts a follow-up that carries it', async () => {
  const { store, gateway, sent, calls } = setup();
  await gateway.handle(says('find the cheapest laptop'));
  store.append({ type: 'task.started', taskId: 't1' as TaskId });
  store.append({ type: 'task.done', taskId: 't1' as TaskId, answer: '$449 at shop.test' });
  await until(() => sent.length === 2, 'the answer');
  assert.equal(sent[1]?.text, '$449 at shop.test');

  await gateway.handle(says('and a mouse?', { replyTo: sent[1]?.messageId }));
  assert.deepEqual(calls.deliver, []);
  assert.deepEqual(calls.start, ['t1', 't2']);
  const follow = store.state().tasks.get('t2' as TaskId);
  assert.equal(follow?.request, 'and a mouse?');
  assert.equal(follow?.follows, 't1');
  assert.ok(!sent.some((s) => /finished, so I did not pass that on/.test(s.text)));
});

test('an unplaced message asks which task, and the number picked routes the original text', async () => {
  const { store, gateway, sent, calls } = setup({ tasks: [['laptop', 'Cheapest laptop'], ['flight', 'Flight to Rome']] });
  const flight = 'flight' as TaskId;

  await gateway.handle(says('make it under $500'));
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0]?.text.split('\n').slice(1, 4), ['1. Cheapest laptop', '2. Flight to Rome', '3. a new task']);
  assert.deepEqual(store.state().clarify.get(CHAT), { text: 'make it under $500', candidates: ['laptop', 'flight'] });

  await gateway.handle(says('2'));
  assert.equal(store.state().clarify.has(CHAT), false);
  assert.deepEqual(calls.deliver, [[flight, 'make it under $500']]);
});

test('the pick can name the task, or choose a new task', async () => {
  const { store, gateway, calls } = setup({ tasks: [['laptop', 'Cheapest laptop'], ['flight', 'Flight to Rome']] });

  await gateway.handle(says('window seat'));
  await gateway.handle(says('the flight to rome one'));
  assert.deepEqual(calls.deliver, [['flight', 'window seat']]);

  await gateway.handle(says('book a table at Luca'));
  await gateway.handle(says('3'));
  assert.deepEqual(calls.start, ['t1']);
  assert.equal(store.state().tasks.get('t1' as TaskId)?.request, 'book a table at Luca');
});

test('a pick that is not understood is asked again once, then set aside', async () => {
  const { store, gateway, sent, calls } = setup({ tasks: [['laptop', 'Cheapest laptop'], ['flight', 'Flight to Rome']] });

  await gateway.handle(says('cheaper please'));
  await gateway.handle(says('hmm'));
  assert.match(sent[1]?.text ?? '', /did not catch that[\s\S]*1\. Cheapest laptop\n2\. Flight to Rome\n3\. a new task/);
  assert.equal(store.state().clarify.has(CHAT), true);

  await gateway.handle(says('whatever'));
  assert.equal(store.state().clarify.has(CHAT), false);
  assert.match(sent[2]?.text ?? '', /set it aside/);
  assert.deepEqual(calls.deliver, []);
  assert.deepEqual(calls.start, []);
});

test('/stop stops the only open task and leaves task.stopped to the runner', async () => {
  const { store, gateway, calls } = setup({ tasks: [['laptop', 'Cheapest laptop']] });
  const laptop = 'laptop' as TaskId;
  await gateway.handle(says('/stop'));
  assert.deepEqual(calls.stop, [laptop]);
  const types = store.events({ taskId: laptop }).map((e) => e.type);
  assert.ok(types.includes('task.stop_requested'));
  assert.ok(!types.includes('task.stopped'));
  const requested = store.events({ taskId: laptop }).find((e) => e.type === 'task.stop_requested');
  assert.equal(requested?.type === 'task.stop_requested' && requested.by, 'telegram');
});

test('/stop with several open tasks asks which, and /stop <number> stops that one', async () => {
  const { store, gateway, sent, calls } = setup({ tasks: [['laptop', 'Cheapest laptop'], ['flight', 'Flight to Rome']] });
  await gateway.handle(says('/stop'));
  assert.deepEqual(calls.stop, []);
  assert.match(sent[0]?.text ?? '', /Which task[\s\S]*1\. Cheapest laptop\n2\. Flight to Rome/);
  await gateway.handle(says('/stop 2'));
  assert.deepEqual(calls.stop, ['flight']);
});

test('/stop@botname as a reply stops the task that message was about', async () => {
  const { store, gateway, sent, calls } = setup({ tasks: [['laptop', 'Cheapest laptop']] });
  await gateway.handle(says('find a flight to Rome'));
  await gateway.handle(says('2'));
  await until(() => sent.some((s) => s.text.includes('New task:')), 'the acknowledgment');
  const ack = sent.find((s) => s.text.includes('New task:'));
  await gateway.handle(says('/stop@browsy_bot', { replyTo: ack?.messageId }));
  assert.deepEqual(calls.stop, ['t1']);
});

test('/model <role> <model> keeps the role\'s endpoint', async () => {
  const { store, gateway, sent } = setup();
  await gateway.handle(says('/model lead claude-bigger'));
  assert.deepEqual(store.state().models.lead, { endpoint: 'anthropic', model: 'claude-bigger' });
  assert.equal(store.events().at(-1)?.type, 'settings.model');
  assert.match(sent[0]?.text ?? '', /claude-bigger on anthropic/);
});

test('/model <role> <endpoint>:<model> changes both', async () => {
  const { store, gateway } = setup();
  await gateway.handle(says('/model judge openai:gpt-mini'));
  assert.deepEqual(store.state().models.judge, { endpoint: 'openai', model: 'gpt-mini' });
});

test('/model rejects an endpoint that is not configured', async () => {
  const { store, gateway, sent } = setup();
  await gateway.handle(says('/model lead nowhere:some-model'));
  assert.deepEqual(store.state().models.lead, DEFAULTS.lead);
  assert.equal(store.events().length, 0);
  assert.match(sent[0]?.text ?? '', /Unknown endpoint "nowhere"/);
});

test('/models shows each role and the configured endpoints; /tasks lists open tasks', async () => {
  const { store, gateway, sent } = setup({ tasks: [['laptop', 'Cheapest laptop']] });
  await gateway.handle(says('/models'));
  assert.match(sent[0]?.text ?? '', /lead: claude-big on anthropic\njudge: claude-small on anthropic\nEndpoints: anthropic \(anthropic\), openai \(openai\)/);
  await gateway.handle(says('/tasks@browsy_bot'));
  assert.match(sent[1]?.text ?? '', /1\. Cheapest laptop \(running, 0 steps\)/);
  await gateway.handle(says('/help'));
  assert.match(sent[2]?.text ?? '', /\/stop/);
});

test('outbound messages start with the title, go into the thread and are recorded', async () => {
  const { store, gateway, sent } = setup({ thread: 77 });
  await gateway.handle(says('find the cheapest laptop'));
  const id = 't1' as TaskId;
  store.append({ type: 'task.started', taskId: id });
  store.append({ type: 'task.asked', taskId: id, question: 'Which size?' });
  const anomaly = { type: 'blocked' as const, severity: 'high' as const, evidence: {} };
  store.append({ type: 'anomaly', taskId: id, step: 3, anomaly, remedy: { kind: 'ask_user', message: 'A login wall blocks me. Can you sign in?' } });
  store.append({ type: 'anomaly', taskId: id, step: 4, anomaly, remedy: { kind: 'course_correct', message: 'try another way' } });
  store.append({ type: 'anomaly', taskId: id, step: 5, anomaly: { ...anomaly, severity: 'medium' }, remedy: { kind: 'ask_user', message: 'quiet' } });
  store.append({ type: 'task.message', taskId: id, text: '15 inch' });
  store.append({ type: 'task.failed', taskId: id, error: 'shop.test is down' });
  await until(() => sent.length === 4, 'four messages');
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(sent.length, 4);
  // In its own thread a message needs no title line.
  assert.deepEqual(sent.map((s) => s.text.split('\n')[0]), [sent[0]?.text.split('\n')[0], 'Which size?', 'A login wall blocks me. Can you sign in?', 'Could not finish: shop.test is down']);
  assert.deepEqual(sent.slice(1).map((s) => s.to.threadId), [77, 77, 77]);
  const recorded = store.events({ taskId: id }).filter((e) => e.type === 'channel.sent');
  assert.equal(recorded.length, 4);
});

test('a failing send is logged and later messages still go out', async (t) => {
  const errors = t.mock.method(console, 'error', () => {});
  const { store, gateway, sent } = setup({ failSends: 1 });
  await gateway.handle(says('find the cheapest laptop'));
  store.append({ type: 'task.started', taskId: 't1' as TaskId });
  store.append({ type: 'task.stopped', taskId: 't1' as TaskId });
  await until(() => sent.length === 1, 'the stopped message');
  assert.equal(sent[0]?.text, 'Stopped.');
  assert.equal(errors.mock.callCount(), 1);
});

test('dispose stops outbound messages', async () => {
  const { store, gateway, sent } = setup({ tasks: [['laptop', 'Cheapest laptop']] });
  gateway.dispose();
  store.append({ type: 'task.done', taskId: 'laptop' as TaskId, answer: 'x' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sent.length, 0);
});

test('a file is never dropped: with no words it starts a task that says where the file is, and as a reply it goes to that task', async () => {
  const { store, gateway, sent, calls } = setup();
  const file = { name: 'tickets.csv', mime: 'text/csv', bytes: 120, path: '/data/files/5/7-tickets.csv' };
  await gateway.handle({ ...says(''), file });
  const task = store.state().tasks.get('t1' as TaskId);
  assert.equal(task?.request, 'Attached file: tickets.csv (text/csv, 120 bytes), saved as /data/files/5/7-tickets.csv');
  assert.deepEqual(calls.start, ['t1']);

  await until(() => sent.length === 1, 'the acknowledgment');
  await gateway.handle({ ...says('use this one instead', { replyTo: sent[0]!.messageId }), file: { ...file, name: 'new.csv', path: '/data/files/5/9-new.csv' } });
  assert.deepEqual(calls.deliver, [['t1', 'use this one instead\nAttached file: new.csv (text/csv, 120 bytes), saved as /data/files/5/9-new.csv']]);

  await gateway.handle(says('   '));
  assert.equal(store.state().tasks.size, 1, 'a message with no words and no file is still nothing');
  gateway.dispose();
});

test('a title starts a message only where it tells two open tasks apart', async () => {
  const { store, gateway, sent } = setup({ tasks: [['laptop', 'Cheapest laptop'], ['rome', 'Flight to Rome']] });
  store.append({ type: 'task.asked', taskId: 'laptop' as TaskId, question: 'Which size?' });
  await until(() => sent.some((s) => s.text.includes('Which size?')), 'the question');
  void gateway;
  assert.equal(sent.at(-1)?.text, 'Cheapest laptop\nWhich size?\n(Reply to this message to answer.)');
});

test('small talk is answered in chat as a chatbot: no task, no "New task" message; a request still starts a task', async () => {
  const judge: Judge = {
    whichTask: async () => ({ confidence: 0 }),
    nameTask: async () => 'Laptop',
    splitTasks: async (t) => [t],
    converse: async (text) => (/^(hi|whats ?up|thanks)/i.test(text) ? 'Hi! All good here. What can I do for you?' : undefined),
  };
  const { store, gateway, sent, calls } = setup({ judge });
  await gateway.handle(says('hi'));
  assert.deepEqual(sent.map((s) => s.text), ['Hi! All good here. What can I do for you?']);
  assert.equal(store.state().tasks.size, 0);
  assert.deepEqual(calls.start, []);
  await gateway.handle(says('find the cheapest laptop'));
  assert.equal(store.state().tasks.size, 1);
});

test('a message becomes a task, said to the person, only when its first browser opens: an answer with no browser is the one reply', async () => {
  const { store, gateway, sent } = setup({ noBrowser: true });
  await gateway.handle(says('what is the capital of France?'));
  store.append({ type: 'task.started', taskId: 't1' as TaskId });
  store.append({ type: 'task.done', taskId: 't1' as TaskId, answer: 'Paris.' });
  await until(() => sent.length === 1, 'the answer');
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(sent.map((s) => s.text), ['Paris.']);
  assert.ok(sent[0]?.replyTo !== undefined, 'the answer replies to the message that asked');

  await gateway.handle(says('find the cheapest laptop'));
  store.append({ type: 'browser.opened', taskId: 't2' as TaskId, provider: 'test' });
  store.append({ type: 'browser.opened', taskId: 't2' as TaskId, provider: 'test' });
  await until(() => sent.length === 2, 'the task message');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sent.length, 2, 'announced once, however many browsers open');
  assert.match(sent[1]!.text, /^New task: I am opening a browser for this\./);
});
