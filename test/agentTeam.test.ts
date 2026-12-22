// The agent tree: an orchestrator grows it with the team tool, at most three levels deep, and a session
// is the handle on everything under it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BrowsyAgent } from '../src/agent/agent.ts';
import { TeamRefusal, teamTool } from '../src/agent/team.ts';
import type { Session, SessionEvent, ToolResult } from '../src/contracts.ts';
import { LEVELS } from '../src/contracts.ts';
import { call, calls, gate, outputs, say, scripted, scriptedBy, spec, tool, usage, userTexts } from './agentKit.ts';

const team = (action: string, args: Record<string, unknown> = {}) => call('team', { action, ...args });
const on = { on: true, atOnce: 4 } as const;

/** Follows the session until an event matches. */
async function until<E extends SessionEvent>(session: Session, matches: (event: SessionEvent) => event is E): Promise<E> {
  for await (const event of session.events()) if (matches(event)) return event;
  throw new Error('the session ended before the event came');
}
const isWaiting = (e: SessionEvent): e is Extract<SessionEvent, { type: 'waiting' }> => e.type === 'waiting';
const collect = async (session: Session): Promise<SessionEvent[]> => {
  const events: SessionEvent[] = [];
  for await (const event of session.events()) events.push(event);
  return events;
};
const endings = (events: SessionEvent[]): [string, string][] => events.flatMap((e): [string, string][] => (e.type === 'ended' ? [[e.session, e.result.kind]] : []));

test('the team tool grows a tree of three levels: orchestrator, subordinate, worker, each at parent path + its name', async () => {
  const probe = tool('probe');
  const worker = new BrowsyAgent(spec({ name: 'worker', level: 'worker', tools: [probe], model: scripted([() => call('probe'), () => say('Row K is free.')]) }));
  const subordinateModel = scripted([
    () => team('start', { agent: 'worker', name: 'Seats 3pm', task: 'Check the 3pm seats' }),
    () => team('wait'),
    (req) => say(`The 3pm show: ${outputs(req).at(-1)}`),
  ]);
  const subordinate = new BrowsyAgent(spec({ name: 'subordinate', level: 'subordinate', team: on, tools: [probe], model: subordinateModel }), { members: [worker] });
  const orchestratorModel = scripted([
    () => team('start', { agent: 'subordinate', name: 'Dune', task: 'Find seats for Dune' }),
    () => team('wait'),
    (req) => say(`Dune: ${outputs(req).at(-1)}`),
  ]);
  const orchestrator = new BrowsyAgent(spec({ name: 'orchestrator', level: 'orchestrator', team: on, model: orchestratorModel }), { members: [subordinate, worker] });

  const root = orchestrator.start('Book Dune');
  assert.deepEqual(await root.result(), { kind: 'done', answer: 'Dune: /root/dune [done] The 3pm show: /root/dune/seats-3pm [done] Row K is free.' });

  // Starting answers at once with the new agent's path; its answer comes through wait.
  assert.deepEqual(outputs(orchestratorModel.requests[1]!), ['later /root/dune']);
  assert.deepEqual(outputs(subordinateModel.requests[1]!), ['later /root/dune/seats-3pm']);
  assert.deepEqual([probe.ran[0]?.ctx.path, probe.ran[0]?.ctx.level], ['/root/dune/seats-3pm', 'worker']);

  const events = await collect(root);
  const born = events.flatMap((e) => (e.type === 'child' ? [e] : []));
  assert.deepEqual(born.map((e) => e.path), ['/root/dune', '/root/dune/seats-3pm']);
  assert.equal(born[0]?.session, root.id, 'the subordinate is the root\'s child');
  assert.equal(born[1]?.session, born[0]?.child, 'the worker is the subordinate\'s child');
  assert.equal(probe.ran[0]?.ctx.session, born[1]?.child);
  // The root's events carry the whole tree, and each agent ended before the one that waited for it.
  assert.deepEqual(endings(events), [[born[1]!.child, 'done'], [born[0]!.child, 'done'], [root.id, 'done']]);
  assert.deepEqual(root.usage(), { input: usage.input * 8, output: usage.output * 8, cached: 0, costUsd: 0.08, ms: 40 });
});

test('a worker never gets the team tool, whatever its spec says', async () => {
  const other = new BrowsyAgent(spec({ name: 'helper', model: scripted([]) }));
  const stray = tool('hire', undefined, { family: 'team' });
  const model = scripted([() => team('start', { agent: 'helper', task: 'help me' }), () => call('hire'), () => say('Alone, then.')]);
  const worker = new BrowsyAgent(spec({ level: 'worker', team: on, tools: [tool('click'), stray, teamTool([other])], model }), { members: [other] });

  const session = worker.start('do it');
  assert.deepEqual(await session.result(), { kind: 'done', answer: 'Alone, then.' });
  assert.deepEqual(model.requests[0]!.tools.map((t) => t.name), ['click']);
  assert.deepEqual(outputs(model.requests[2]!), ['no_such_tool: There is no tool named "team".', 'no_such_tool: There is no tool named "hire".']);
  assert.equal(stray.ran.length, 0);

  for (const level of ['orchestrator', 'subordinate'] as const) {
    const lead = scripted([() => say('ok')]);
    await new BrowsyAgent(spec({ level, team: on, model: lead })).start('go').result();
    assert.deepEqual(lead.requests[0]!.tools.map((t) => t.name), ['team'], `a ${level} with a team has the team tool`);
  }
  const solo = scripted([() => say('ok')]);
  await new BrowsyAgent(spec({ level: 'orchestrator', team: { on: false }, model: solo })).start('go').result();
  assert.deepEqual(solo.requests[0]!.tools, [], 'an orchestrator without a team has none');
});

test('the tree refuses an agent that is not below its parent; an agent over the number that run at once is started and waits its turn', async () => {
  const peer = new BrowsyAgent(spec({ name: 'peer', level: 'subordinate', model: scripted([]) }));
  const hang = gate();
  const slowWorker = new BrowsyAgent(spec({ name: 'worker', model: scriptedBy({ a: [() => call('hold')], b: [() => say('b done')] }), tools: [tool('hold', async () => (await hang.promise, { kind: 'ok', output: 'held' }))] }));
  const model = scripted([
    () => team('start', { agent: 'peer', task: 'be my equal' }),
    () => team('start', { agent: 'nobody', task: 'x' }),
    () => team('start', { agent: 'worker', name: 'a', task: 'a' }),
    () => team('start', { agent: 'worker', name: 'b', task: 'b' }),
    () => team('fire', {}),
    () => say('Enough.'),
  ]);
  const subordinate = new BrowsyAgent(spec({ name: 'lead', level: 'subordinate', team: { on: true, atOnce: 1 }, model }), { members: [peer, slowWorker] });

  const session = subordinate.start('go');
  assert.equal((await session.result()).kind, 'done');
  const replies = model.requests.slice(1).map((req) => outputs(req).at(-1));
  assert.match(replies[0]!, /^refused: A subordinate cannot start a subordinate/);
  assert.match(replies[1]!, /^no_such_agent: .*You can start: peer \(subordinate\), worker \(worker\)/);
  assert.equal(replies[2], 'later /root/a');
  assert.equal(replies[3], 'later /root/b');
  assert.match(replies[4]!, /^refused: action must be one of/);

  const worker = new BrowsyAgent(spec({ model: scripted([() => say('hi')]) }));
  const alone = worker.start('hi');
  assert.throws(() => worker.start('hi', { parent: alone }), TeamRefusal);
  hang.open();
});

test('agents over the number a team runs at once wait their turn in the order they were started, and a stopped one gives its turn up', async () => {
  const running = new Set<string>();
  const begun: string[] = [];
  let most = 0;
  const gates: Record<string, ReturnType<typeof gate>> = { a: gate(), b: gate(), c: gate(), d: gate(), e: gate() };
  const work = (name: string) => [
    async () => {
      begun.push(name);
      most = Math.max(most, running.add(name).size);
      await gates[name]!.promise;
      running.delete(name);
      return say(`${name} done`);
    },
  ];
  const worker = new BrowsyAgent(spec({ name: 'worker', model: scriptedBy(Object.fromEntries(Object.keys(gates).map((name) => [name, work(name)]))) }));
  const model = scripted([
    () => calls(...Object.keys(gates).map((name): [string, Record<string, unknown>] => ['team', { action: 'start', agent: 'worker', name, task: name }])),
    () => team('interrupt', { name: 'd' }),
    () => team('wait'),
    (req) => say(outputs(req).at(-1) ?? ''),
  ]);
  const lead = new BrowsyAgent(spec({ name: 'lead', level: 'subordinate', team: { on: true, atOnce: 2 }, model }), { members: [worker] }).start('go');

  const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
  await settle();
  assert.deepEqual(begun, ['a', 'b'], 'two run, the rest wait');
  assert.deepEqual(outputs(model.requests[1]!), ['later /root/a', 'later /root/b', 'later /root/c', 'later /root/d', 'later /root/e'], 'every start was accepted');
  gates.a!.open();
  await settle();
  assert.deepEqual(begun, ['a', 'b', 'c']);
  gates.b!.open();
  await settle();
  assert.deepEqual(begun, ['a', 'b', 'c', 'e'], 'd was stopped while it waited, so e took the next place');
  gates.c!.open();
  gates.e!.open();
  assert.deepEqual(await lead.result(), { kind: 'done', answer: '/root/a [done] a done\n/root/b [done] b done\n/root/c [done] c done\n/root/d [stopped]\n/root/e [done] e done' });
  assert.equal(most, 2);
});

test('two agents with one name get different paths, and a second message to a finished agent starts it again', async () => {
  const worker = new BrowsyAgent(spec({ name: 'worker', model: scriptedBy({ 'check 7pm': [() => say('7pm: row K'), () => say('7pm: row K has 4 seats')], 'check 9pm': [() => say('9pm: full')] }) }));
  const model = scripted([
    () => team('start', { agent: 'worker', name: 'check', task: 'check 7pm' }),
    () => team('start', { agent: 'worker', name: 'check', task: 'check 9pm' }),
    () => team('wait', { names: ['check', '/root/check-2'] }),
    () => team('message', { name: 'check', text: 'how many seats?' }),
    () => team('wait', { names: ['check'] }),
    () => team('list'),
    () => say('Done.'),
  ]);
  const root = new BrowsyAgent(spec({ level: 'orchestrator', team: on, model }), { members: [worker] }).start('go');

  await root.result();
  const replies = model.requests.slice(1).map((req) => outputs(req).at(-1));
  assert.deepEqual(replies, [
    'later /root/check',
    'later /root/check-2',
    '/root/check [done] 7pm: row K\n/root/check-2 [done] 9pm: full',
    '/root/check had ended its turn and starts a new one with the message.',
    '/root/check [done] 7pm: row K has 4 seats',
    '/root/check [done] 7pm: row K has 4 seats\n/root/check-2 [done] 9pm: full',
  ]);
});

test('an agent offered as a tool starts under the session that calls it', async () => {
  const worker = new BrowsyAgent(spec({ name: 'Seat Checker', model: scripted([() => say('Row K.')]) }));
  const starter = worker.asTool();
  assert.deepEqual([starter.name, starter.family, starter.answersLater, starter.levels], ['start_seat_checker', 'team', true, ['orchestrator', 'subordinate']]);
  assert.deepEqual(new BrowsyAgent(spec({ level: 'orchestrator', model: scripted([]) })).asTool().levels, [], 'nothing is above an orchestrator');

  const model = scripted([() => call('start_seat_checker', { task: 'check seats', name: 'seats' }), () => team('wait'), (req) => say(outputs(req).at(-1) ?? '')]);
  const root = new BrowsyAgent(spec({ level: 'orchestrator', team: on, tools: [starter], model })).start('go');
  assert.deepEqual(await root.result(), { kind: 'done', answer: '/root/seats [done] Row K.' });
  assert.deepEqual(outputs(model.requests[1]!), ['later /root/seats']);
});

test('an action a worker is waiting on shows at the root, and the root approves it', async () => {
  const pay = tool('pay', (_args, ctx): ToolResult => (ctx.approved === 'pay-1' ? { kind: 'ok', output: 'paid' } : { kind: 'needs_you', reason: 'paying', question: 'Pay $12?', actionId: 'pay-1' }));
  const worker = new BrowsyAgent(spec({ name: 'worker', tools: [pay], model: scripted([() => call('pay'), () => say('Paid $12.')]) }));
  const model = scripted([() => team('start', { agent: 'worker', name: 'buyer', task: 'buy it' }), () => team('wait'), (req) => say(outputs(req).at(-1) ?? '')]);
  const root = new BrowsyAgent(spec({ level: 'orchestrator', team: on, model }), { members: [worker] }).start('Buy a ticket');

  const asked = await until(root, isWaiting);
  assert.notEqual(asked.session, root.id);
  assert.deepEqual(root.waiting().map(({ askedAt: _at, ...action }) => action), [{ id: 'pay-1', tool: 'pay', args: {}, reason: 'paying', question: 'Pay $12?' }]);
  assert.equal(root.status(), 'working', 'the root itself is still working: it waits for its worker');
  assert.equal(pay.ran.length, 1);

  root.approve('pay-1');
  assert.deepEqual(root.waiting(), []);
  assert.deepEqual(await root.result(), { kind: 'done', answer: '/root/buyer [done] Paid $12.' });
  assert.deepEqual(pay.ran.map((r) => r.ctx.approved), [undefined, 'pay-1']);
});

test('a question a worker asks is answered through the root, by the action it waits on', async () => {
  const ask = tool('ask_user', (): ToolResult => ({ kind: 'needs_you', reason: 'question', question: 'Which city?', actionId: 'q-1' }));
  const worker = new BrowsyAgent(spec({ name: 'worker', tools: [ask], model: scripted([() => call('ask_user'), (req) => say(`Cinemas for: ${outputs(req).at(-1)}`)]) }));
  const model = scripted([() => team('start', { agent: 'worker', name: 'finder', task: 'find a cinema' }), () => team('wait'), (req) => say(outputs(req).at(-1) ?? '')]);
  const root = new BrowsyAgent(spec({ level: 'orchestrator', team: on, model }), { members: [worker] }).start('Find a cinema');

  const asked = await until(root, isWaiting);
  root.answer(asked.action.id, 'Pune');
  assert.deepEqual(await root.result(), { kind: 'done', answer: '/root/finder [done] Cinemas for: The person replied: Pune' });
  assert.equal(ask.ran.length, 1);
});

test('a message to a waiting orchestrator ends its wait early, and it can interrupt an agent', async () => {
  const hold = tool('hold', () => new Promise<ToolResult>(() => undefined));
  const worker = new BrowsyAgent(spec({ name: 'worker', tools: [hold], model: scripted([() => call('hold')]) }));
  const model = scripted([
    () => team('start', { agent: 'worker', name: 'slow', task: 'take your time' }),
    () => team('wait'),
    () => team('interrupt', { name: 'slow' }),
    () => team('list'),
    () => say('Stopped it.'),
  ]);
  const root = new BrowsyAgent(spec({ level: 'orchestrator', team: on, model }), { members: [worker] }).start('go');

  await until(root, (e): e is SessionEvent => e.type === 'item' && e.item.kind === 'tool_call' && e.item.args.action === 'wait');
  root.send('Never mind, stop');
  assert.deepEqual(await root.result(), { kind: 'done', answer: 'Stopped it.' });
  assert.equal(outputs(model.requests[2]!).at(-1), 'A new message for you arrived, so the wait ended early.\n/root/slow [working]');
  assert.equal(userTexts(model.requests[2]!).at(-1), 'Never mind, stop');
  assert.equal(outputs(model.requests[3]!).at(-1), '/root/slow was told to stop.');
  assert.equal(outputs(model.requests[4]!).at(-1), '/root/slow [stopped]');
});

test('when a session ends or is cancelled, the agents under it are stopped', async () => {
  const holding = [gate(), gate()];
  let held = 0;
  const signals: AbortSignal[] = [];
  const hold = tool('hold', (_args, ctx) => {
    signals.push(ctx.signal);
    holding[held++]?.open();
    return new Promise<ToolResult>(() => undefined);
  });
  const worker = () => new BrowsyAgent(spec({ name: 'worker', tools: [hold], model: scripted([() => call('hold')]) }));
  const start = () => team('start', { agent: 'worker', name: 'w', task: 'work' });

  const early = new BrowsyAgent(spec({ level: 'orchestrator', team: on, model: scripted([start, async () => (await holding[0]!.promise, say('Not waiting.'))]) }), { members: [worker()] }).start('go');
  assert.deepEqual(await early.result(), { kind: 'done', answer: 'Not waiting.' });
  assert.deepEqual(endings(await collect(early)).map(([, kind]) => kind), ['stopped', 'done']);

  const cancelled = new BrowsyAgent(spec({ level: 'orchestrator', team: on, model: scripted([start, () => team('wait')]) }), { members: [worker()] }).start('go');
  await holding[1]!.promise;
  cancelled.cancel();
  assert.deepEqual(await cancelled.result(), { kind: 'stopped', by: 'you' });
  assert.deepEqual(endings(await collect(cancelled)).map(([, kind]) => kind), ['stopped', 'stopped']);
  assert.deepEqual(signals.map((s) => s.aborted), [true, true], 'their tools were told to stop');
  assert.deepEqual(LEVELS, ['orchestrator', 'subordinate', 'worker']);
});
