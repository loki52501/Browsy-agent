// The Session state machine, driven through Agent.start and the Session's public methods with a scripted model.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BrowsyAgent } from '../src/agent/agent.ts';
import type { CompleteReply, Item, SessionEvent, Session, ToolResult } from '../src/contracts.ts';
import { call, calls, fakeBrowser, gate, outputs, results, say, scripted, spec, tool, usage, userTexts } from './agentKit.ts';

const collect = async (session: Session): Promise<SessionEvent[]> => {
  const events: SessionEvent[] = [];
  for await (const event of session.events()) events.push(event);
  return events;
};
const statuses = (events: SessionEvent[], session: Session): string[] => events.flatMap((e) => (e.type === 'status' && e.session === session.id ? [e.status] : []));
const kinds = (items: Item[]): string[] => items.map((item) => item.kind);

test('a turn: the tool calls of each model reply run in order, their results go back, and a reply with no call is the answer', async () => {
  const order: string[] = [];
  const look = tool('look', (args) => {
    order.push(`look ${args.at}`);
    return { kind: 'ok', output: `saw ${args.at}` };
  });
  const note = tool('note', () => {
    order.push('note');
    return { kind: 'ok', output: 'noted' };
  });
  const model = scripted([() => calls(['look', { at: 'a' }], ['note', {}], ['look', { at: 'b' }]), () => say('It is b.')]);
  const session = new BrowsyAgent(spec({ model, tools: [look, note], instructions: 'Find it.' })).start('Which one?');

  assert.equal(session.status(), 'working');
  assert.deepEqual([session.path, session.level, session.parent], ['/root', 'worker', undefined]);
  assert.deepEqual(await session.result(), { kind: 'done', answer: 'It is b.' });
  assert.equal(session.status(), 'done');
  assert.deepEqual(order, ['look a', 'note', 'look b']);

  const [first, second] = model.requests;
  assert.deepEqual([first?.instructions, userTexts(first!), first?.tools.map((t) => t.name)], ['Find it.', ['Which one?'], ['look', 'note']]);
  assert.deepEqual(outputs(second!), ['saw a', 'noted', 'saw b']);
  assert.deepEqual(kinds(session.items()), ['message', 'tool_call', 'tool_call', 'tool_call', 'tool_result', 'tool_result', 'tool_result', 'message']);
  const [turn] = session.turns();
  assert.deepEqual([session.turns().length, turn?.n, turn?.items.length], [1, 1, 8]);
  assert.ok(turn?.endedAt !== undefined && turn.endedAt >= turn.startedAt);
  assert.deepEqual(session.usage(), { input: 200, output: 20, cached: 0, costUsd: 0.02, ms: 10 });
});

test('a call to a tool the agent does not have, and one the tool refuses, come back as errors and run nothing', async () => {
  const picky = tool('picky', undefined, { check: (args) => (args.n === 1 ? { ok: true } : { ok: false, message: 'n must be 1' }) });
  const model = scripted([() => calls(['fly', {}], ['picky', { n: 2 }], ['picky', { n: 1 }]), () => say('done')]);
  const session = new BrowsyAgent(spec({ model, tools: [picky] })).start('go');

  assert.equal((await session.result()).kind, 'done');
  assert.deepEqual(outputs(model.requests[1]!), ['no_such_tool: There is no tool named "fly".', 'refused: n must be 1', 'ok']);
  assert.deepEqual(picky.ran.map((r) => r.args), [{ n: 1 }]);
});

test('send to a working session steers it: the message is in the next model call of the same turn', async () => {
  const started = gate();
  const release = gate();
  const slow = tool('slow', async () => {
    started.open();
    await release.promise;
    return { kind: 'ok', output: 'looked' };
  });
  const model = scripted([() => call('slow'), () => say('Blue ones, as asked.')]);
  const session = new BrowsyAgent(spec({ model, tools: [slow] })).start('Find kettles');

  await started.promise;
  session.send('Only blue ones');
  assert.equal(session.status(), 'working');
  release.open();

  assert.deepEqual(await session.result(), { kind: 'done', answer: 'Blue ones, as asked.' });
  assert.deepEqual(userTexts(model.requests[1]!), ['Find kettles', 'Only blue ones']);
  assert.equal(session.turns().length, 1);
});

test('a message that arrives while the model writes its answer is read before the turn ends', async () => {
  const asked = gate();
  const release = gate();
  const model = scripted([
    async () => {
      asked.open();
      await release.promise;
      return say('Here are all kettles.');
    },
    () => say('Here are the blue kettles.'),
  ]);
  const session = new BrowsyAgent(spec({ model })).start('Find kettles');

  await asked.promise;
  session.send('Only blue ones');
  release.open();

  assert.deepEqual(await session.result(), { kind: 'done', answer: 'Here are the blue kettles.' });
  assert.deepEqual(userTexts(model.requests[1]!), ['Find kettles', 'Only blue ones']);
});

test('send to a session at rest starts a new turn on the same history', async () => {
  const model = scripted([() => say('Dune is at 7pm.'), () => say('Hexed is at 8pm.')]);
  const session = new BrowsyAgent(spec({ model })).start('When is Dune?');
  assert.deepEqual(await session.result(), { kind: 'done', answer: 'Dune is at 7pm.' });

  session.send('And Hexed?');
  assert.equal(session.status(), 'working');
  assert.deepEqual(await session.result(), { kind: 'done', answer: 'Hexed is at 8pm.' });

  assert.deepEqual(session.turns().map((t) => [t.n, kinds(t.items)]), [[1, ['message', 'message']], [2, ['message', 'message']]]);
  assert.deepEqual(model.requests[1]!.items.map((item) => (item.kind === 'message' ? `${item.role}: ${item.text}` : item.kind)), ['user: When is Dune?', 'assistant: Dune is at 7pm.', 'user: And Hexed?']);
});

test('a session started with nothing to do is idle until the first send', async () => {
  const model = scripted([() => say('hello')]);
  const session = new BrowsyAgent(spec({ model })).start('');
  const waiting = session.result();
  assert.equal(session.status(), 'idle');
  assert.equal(model.requests.length, 0);

  session.send('hi');
  assert.deepEqual(await waiting, { kind: 'done', answer: 'hello' });
});

test('cancel stops a working session at once, without waiting for a slow tool, and leaves every call answered', async () => {
  const started = gate();
  const slow = tool('slow', () => {
    started.open();
    return new Promise<ToolResult>(() => undefined);
  });
  const model = scripted([() => calls(['slow', {}], ['slow', {}]), () => say('Started over.')]);
  const browser = fakeBrowser();
  const session = new BrowsyAgent(spec({ model, tools: [slow, tool('click', undefined, { family: 'browser' })] })).start('go', { browser: browser.provider });

  await started.promise;
  session.cancel();
  assert.equal(session.status(), 'stopped');
  assert.deepEqual(await session.result(), { kind: 'stopped', by: 'you' });
  assert.deepEqual([browser.state.opened, browser.state.closed], [1, 1], 'the browser is closed by the time the result is known');
  assert.deepEqual(results({ items: session.items() }).map((r) => r.kind === 'error' && r.errorClass), ['cancelled', 'cancelled']);
  assert.equal(slow.ran.length, 1, 'the second call never ran');
  session.cancel();
  assert.equal(session.status(), 'stopped');

  session.send('Start over');
  assert.deepEqual(await session.result(), { kind: 'done', answer: 'Started over.' });
  assert.deepEqual(userTexts(model.requests[1]!), ['go', 'Start over']);
});

test('a signal from outside cancels the session, also while the model is thinking', async () => {
  const asked = gate();
  const abort = new AbortController();
  const model = scripted([
    (req) => {
      asked.open();
      return new Promise((_, reject) => req.signal?.addEventListener('abort', () => reject(new Error('aborted'))));
    },
  ]);
  const session = new BrowsyAgent(spec({ model })).start('go', { signal: abort.signal });
  await asked.promise;
  abort.abort();
  assert.deepEqual(await session.result(), { kind: 'stopped', by: 'you' });
});

/** A tool that stops for the person unless this exact action was approved. */
const pay = () =>
  tool('pay', (args, ctx): ToolResult => (ctx.approved === 'pay-9' ? { kind: 'ok', output: `paid ${args.amount}` } : { kind: 'needs_you', reason: 'paying', question: `Pay ${args.amount}?`, actionId: 'pay-9' }));

test('a tool that needs the person parks the session; approve runs that call again with the approval', async () => {
  const tool = pay();
  const model = scripted([() => call('pay', { amount: '$12' }), () => say('Paid.')]);
  const session = new BrowsyAgent(spec({ model, tools: [tool] })).start('Buy the ticket');

  assert.deepEqual(await session.result(), { kind: 'needs_you', question: 'Pay $12?' });
  assert.equal(session.status(), 'needs_you');
  assert.deepEqual(session.waiting().map(({ askedAt: _at, ...action }) => action), [{ id: 'pay-9', tool: 'pay', args: { amount: '$12' }, reason: 'paying', question: 'Pay $12?' }]);
  assert.equal(model.requests.length, 1, 'the model is not asked again while the person decides');

  session.approve('not-this-one');
  assert.equal(session.status(), 'needs_you');
  session.approve('pay-9');
  assert.equal(session.status(), 'working');
  assert.deepEqual(session.waiting(), []);

  assert.deepEqual(await session.result(), { kind: 'done', answer: 'Paid.' });
  assert.deepEqual(tool.ran.map((r) => r.ctx.approved), [undefined, 'pay-9']);
  assert.deepEqual(outputs(model.requests[1]!), ['paid $12']);
  const events = await collect(session);
  assert.deepEqual(statuses(events, session), ['working', 'needs_you', 'working', 'done']);
  assert.deepEqual(events.flatMap((e) => (e.type === 'waiting' ? [e.action.id] : [])), ['pay-9']);
});

test('reject feeds the refusal back to the model and the action is never done', async () => {
  const tool = pay();
  const model = scripted([() => call('pay', { amount: '$12' }), () => say('I did not pay.')]);
  const session = new BrowsyAgent(spec({ model, tools: [tool] })).start('Buy the ticket');

  await session.result();
  session.reject('pay-9', 'too expensive');

  assert.deepEqual(await session.result(), { kind: 'done', answer: 'I did not pay.' });
  assert.equal(tool.ran.length, 1);
  assert.deepEqual(outputs(model.requests[1]!), ['rejected: The person said no: too expensive. Nothing was done.']);
});

test('a message to a session parked on an action is a no with that message; cancel while parked stops it', async () => {
  const tool = pay();
  const model = scripted([() => call('pay', { amount: '$12' }), () => call('pay', { amount: '$9' })]);
  const session = new BrowsyAgent(spec({ model, tools: [tool] })).start('Buy the ticket');

  await session.result();
  session.send('use the cheaper seat');
  assert.deepEqual(await session.result(), { kind: 'needs_you', question: 'Pay $9?' });
  assert.match(outputs(model.requests[1]!)[0]!, /^rejected: The person said no: use the cheaper seat/);

  session.cancel();
  assert.deepEqual(await session.result(), { kind: 'stopped', by: 'you' });
  assert.deepEqual(session.waiting(), []);
  assert.equal(tool.ran.every((r) => r.ctx.approved === undefined), true);
});

test('a tool marked needsYes does not run until the person says yes', async () => {
  const send = tool('send_email', () => ({ kind: 'ok', output: 'sent' }), { needsYes: true });
  const model = scripted([() => call('send_email', { to: 'a@b.test' }), () => say('Sent.')]);
  const session = new BrowsyAgent(spec({ model, tools: [send] })).start('Mail it');

  const parked = await session.result();
  assert.equal(parked.kind, 'needs_you');
  const [action] = session.waiting();
  assert.deepEqual([action?.tool, action?.reason, action?.args], ['send_email', 'needs_yes', { to: 'a@b.test' }]);
  assert.equal(send.ran.length, 0);

  session.approve(action!.id);
  assert.deepEqual(await session.result(), { kind: 'done', answer: 'Sent.' });
  assert.deepEqual(send.ran.map((r) => r.ctx.approved), [action!.id]);
});

test('a question from a tool is answered by the next message', async () => {
  const ask = tool('ask_user', (args): ToolResult => ({ kind: 'needs_you', reason: 'question', question: String(args.question), actionId: 'q1' }));
  const model = scripted([() => call('ask_user', { question: 'Which city?' }), () => say('Showing Pune.')]);
  const session = new BrowsyAgent(spec({ model, tools: [ask] })).start('Find a cinema');

  assert.deepEqual(await session.result(), { kind: 'needs_you', question: 'Which city?' });
  session.send('Pune');
  assert.deepEqual(await session.result(), { kind: 'done', answer: 'Showing Pune.' });
  assert.deepEqual(outputs(model.requests[1]!), ['The person replied: Pune']);
  assert.equal(ask.ran.length, 1);
});

test('a model that breaks fails the session with its error, and a tool that throws is an error the model reads', async () => {
  const broken = new BrowsyAgent(spec({ model: scripted([]) })).start('go');
  assert.deepEqual(await broken.result(), { kind: 'failed', error: 'the script has no turn 1' });
  assert.equal(broken.status(), 'failed');

  const model = scripted([() => call('crash'), () => say('It crashed.')]);
  const crash = tool('crash', () => Promise.reject(new Error('boom')));
  const session = new BrowsyAgent(spec({ model, tools: [crash] })).start('go');
  assert.deepEqual(await session.result(), { kind: 'done', answer: 'It crashed.' });
  assert.deepEqual(outputs(model.requests[1]!), ['tool_failed: boom']);
});

test('with no budget a long run is not cut short, but a session that keeps failing the same way is warned, then stopped as stuck', async () => {
  let n = 0;
  const steady = new BrowsyAgent(spec({ model: scripted([...Array.from({ length: 60 }, () => () => call('count')), () => say('Counted to 60.')]), tools: [tool('count', () => ({ kind: 'ok', output: String(++n) }))] })).start('count');
  assert.deepEqual(await steady.result(), { kind: 'done', answer: 'Counted to 60.' });

  const model = scripted(Array.from({ length: 30 }, () => () => call('click', { ref: 'e1' })));
  const click = tool('click', (): ToolResult => ({ kind: 'error', errorClass: 'stale_ref', message: 'e1 is gone' }));
  const session = new BrowsyAgent(spec({ model, tools: [click] })).start('click it');

  assert.deepEqual(await session.result(), { kind: 'stopped', by: 'stuck' });
  assert.equal(session.status(), 'stopped');
  const warnings = (await collect(session)).flatMap((e) => (e.type === 'warning' ? [e.note] : []));
  assert.ok(warnings.length >= 3, 'it was warned before it was stopped');
  assert.ok(click.ran.length < 30, 'it did not run the whole script');
  const told = model.requests.flatMap(userTexts).filter((text) => text.startsWith('[Supervisor]'));
  assert.match(told[0] ?? '', /^\[Supervisor\] .*failed/);
});

test('one reply with many failing calls is one warning: the model reads it and can change course before it counts as stuck', async () => {
  const click = tool('click', (): ToolResult => ({ kind: 'error', errorClass: 'stale_ref', message: 'gone' }));
  const many = (): CompleteReply => calls(...Array.from({ length: 12 }, (_, i): [string, Record<string, unknown>] => ['click', { ref: `e${i}` }]));
  const model = scripted([many, (req) => say(userTexts(req).filter((text) => text.startsWith('[Supervisor]')).length > 0 ? 'I will try another way.' : 'unwarned')]);
  const session = new BrowsyAgent(spec({ model, tools: [click] })).start('click them all');
  assert.deepEqual(await session.result(), { kind: 'done', answer: 'I will try another way.' });
  assert.equal(click.ran.length, 12);
});

test('events replays what happened, then follows until the session ends', async () => {
  const release = gate();
  const model = scripted([() => call('wait'), () => say('Done.')]);
  const session = new BrowsyAgent(spec({ model, tools: [tool('wait', async () => (await release.promise, { kind: 'ok', output: 'waited' }))] })).start('go');

  const following = collect(session);
  release.open();
  const live = await following;
  const replay = await collect(session);

  assert.deepEqual(replay, live);
  assert.deepEqual(live.map((e) => (e.type === 'item' ? e.item.kind : e.type === 'status' ? e.status : e.type)), ['working', 'message', 'tool_call', 'tool_result', 'message', 'done', 'ended']);
  assert.deepEqual(live.at(-1), { type: 'ended', session: session.id, result: { kind: 'done', answer: 'Done.' } });
  assert.ok(live.every((e) => e.session === session.id));
});

test('a budget, when the owner sets one, ends the work with one last call that has no tools', async () => {
  const look = tool('look');
  const model = scripted([() => call('look'), () => call('look'), () => say('Here is what I have.')]);
  const session = new BrowsyAgent(spec({ model, tools: [look], budget: { steps: 2 } })).start('look around');

  assert.deepEqual(await session.result(), { kind: 'done', answer: 'Here is what I have.' });
  assert.equal(look.ran.length, 2);
  const last = model.requests[2]!;
  assert.deepEqual(last.tools, []);
  assert.match(userTexts(last).at(-1) ?? '', /used all of your budget/);
});

test('a session with browser tools gets its own browser for the turn; one without never opens it', async () => {
  const browser = fakeBrowser();
  const click = tool('click', undefined, { family: 'browser' });
  const worker = new BrowsyAgent(spec({ model: scripted([() => call('click'), () => say('Clicked.')]), tools: [click] })).start('click', { browser: browser.provider, slug: 'Seats 3pm' });
  await worker.result();
  assert.deepEqual([browser.state.opened, browser.state.closed, browser.state.labels], [1, 1, ['seats-3pm']]);
  assert.ok(click.ran[0]?.ctx.browser, 'the tool was handed the browser');
  assert.deepEqual([click.ran[0]?.ctx.session, click.ran[0]?.ctx.path, click.ran[0]?.ctx.level], [worker.id, '/seats-3pm', 'worker']);

  const planner = new BrowsyAgent(spec({ model: scripted([() => call('think'), () => say('Planned.')]), tools: [tool('think')] })).start('plan', { browser: browser.provider });
  await planner.result();
  assert.equal(browser.state.opened, 1);
});

test('a CAPTCHA page gets a supervisor note to call captcha, not a question to the person', async () => {
  const browser = fakeBrowser();
  const open = tool('navigate', () => ((browser.state.page = { url: 'https://shop.test/wall', title: 'Just a moment...', text: 'Checking your browser' }), { kind: 'ok', output: 'opened' }), { family: 'browser' });
  const model = scripted([() => call('navigate'), () => say('I will solve it.')]);
  const session = new BrowsyAgent(spec({ model, tools: [open] })).start('open the shop', { browser: browser.provider });
  assert.deepEqual(await session.result(), { kind: 'done', answer: 'I will solve it.' });
  assert.match(userTexts(model.requests[1]!).at(-1) ?? '', /^\[Supervisor\] .*Call captcha/);
});

test('a page that blocks the agent is handed to the person, and the session goes on when they reply', async () => {
  const browser = fakeBrowser();
  // A sign-in wall: the agent never types a password, so the person signs in.
  const wall = { url: 'https://shop.test/login', title: 'Sign in', text: 'Log in to continue', elements: [{ ref: 'e1', role: 'textbox', name: 'Password', type: 'password' }] };
  const open = tool(
    'navigate',
    () => {
      browser.state.page = wall as typeof browser.state.page;
      return { kind: 'ok', output: 'opened' };
    },
    { family: 'browser' },
  );
  const model = scripted([() => call('navigate'), () => say('Past the wall.')]);
  const session = new BrowsyAgent(spec({ model, tools: [open] })).start('open the shop', { browser: browser.provider });

  const parked = await session.result();
  assert.equal(parked.kind, 'needs_you');
  assert.match(parked.kind === 'needs_you' ? parked.question : '', /sign in/i);
  browser.state.page = { url: 'https://shop.test/', title: 'Shop', text: 'Welcome' };
  session.send('solved it');

  assert.deepEqual(await session.result(), { kind: 'done', answer: 'Past the wall.' });
  assert.match(userTexts(model.requests[1]!).at(-1) ?? '', /^\[Supervisor\] .*The person replied: solved it$/);
});

test('skills are loaded by name when the agent asks, and an output shape gives the answer as data', async () => {
  const model = scripted([() => call('load_skill', { name: 'seats' }), () => call('load_skill', { name: 'toString' }), () => say('{"row":"K","free":4}')]);
  const session = new BrowsyAgent(spec({ model, skills: { seats: 'Count free seats row by row.' }, output: { type: 'object' } })).start('check seats');

  assert.deepEqual(await session.result(), { kind: 'done', answer: '{"row":"K","free":4}', data: { row: 'K', free: 4 } });
  assert.deepEqual(outputs(model.requests[1]!), ['Count free seats row by row.']);
  assert.match(outputs(model.requests[2]!)[1]!, /^refused: There is no skill "toString"/);
  assert.deepEqual(model.requests[0]!.output, { type: 'object' });
});

test('near the model context size the conversation is compacted by the model before the next call', async () => {
  const model = scripted([() => call('read'), () => say('Read it.')], {
    contextTokens: 1_000,
    compact: async (items) => [{ kind: 'summary', text: 'read a long page', replaces: items.length, at: 0 }],
  });
  const session = new BrowsyAgent(spec({ model, tools: [tool('read', () => ({ kind: 'ok', output: 'x'.repeat(4_000) }))] })).start('read it');

  await session.result();
  assert.deepEqual(model.requests[1]!.items, [{ kind: 'summary', text: 'read a long page', replaces: 3, at: 0 }]);
  assert.equal(session.items().length, 4, 'the session keeps every item for the record');
  assert.deepEqual(session.usage().input, usage.input * 2);
});
