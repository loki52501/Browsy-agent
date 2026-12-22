// CATScan on Browsy's real parts: the crew, runner, gateway and taps, with a scripted model and a
// fake browser. One request with several agents is one trace whose task spans form the agent tree.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { BrowsyAgent } from '../src/agent/agent.ts';
import { createCrew } from '../src/agent/crew.ts';
import type { Action, BrowserProvider, Channel, ChannelRef, Inbound, ModelReply, ModelRequest, Observation, TaskId } from '../src/contracts.ts';
import { createGateway } from '../src/gateway.ts';
import { ClaudeModel } from '../src/models/claudeModel.ts';
import { createRouter } from '../src/models/router.ts';
import { createMonitor, type Monitor } from '../src/monitor/index.ts';
import type { SpanRecord } from '../src/monitor/model.ts';
import { createMemoryTelemetry } from '../src/monitor/store/memory.ts';
import { summarize } from '../src/monitor/summary.ts';
import { buildReport } from '../scripts/monitor-report.ts';
import { createRunner } from '../src/runner.ts';
import { openStore } from '../src/store.ts';
import { createRegistry } from '../src/tools/registry.ts';
import { chatOn, clickTool, navigateTool, spec } from './agentKit.ts';
import { fakeKey, fakeProvider } from './modelFake.ts';

const dirs: string[] = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

async function monitorOn(env: Record<string, string> = {}): Promise<Monitor & { store: NonNullable<Monitor['store']> }> {
  const dir = mkdtempSync(join(tmpdir(), 'browsy-monitor-'));
  dirs.push(dir);
  const monitor = await createMonitor({ env, dataDir: dir, codeVersion: 'test', store: createMemoryTelemetry(), settings: () => ({ lead: 'fake:scripted' }) });
  assert.ok(monitor.store);
  return monitor as Monitor & { store: NonNullable<Monitor['store']> };
}

// ---------- scripted parts ----------

const usage = { input: 1_200, output: 80, cached: 1_000 };
const call = (name: string, args: Record<string, unknown> = {}): ModelReply => ({ text: '', calls: [{ id: '', name, args }], usage, stop: 'tool' });
const say = (text: string): ModelReply => ({ text, calls: [], usage, stop: 'end' });
const team = (action: string, args: Record<string, unknown> = {}): ModelReply => call('team', { action, ...args });
const choice = { endpoint: 'fake', model: 'claude-opus-5-5' };

/** A router whose one endpoint plays each agent's script, chosen by the task the agent was started on. */
function scriptedRouter(scripts: Record<string, Array<(req: ModelRequest) => ModelReply>>) {
  const turns = new Map<string, number>();
  return createRouter([
    {
      name: 'fake',
      kind: 'anthropic',
      contextTokens: 100_000,
      async complete(_model, req) {
        const first = req.messages[0];
        const request = first && first.role === 'user' ? first.text : '';
        const script = scripts[request];
        assert.ok(script, `no script for "${request}"`);
        const n = turns.get(request) ?? 0;
        turns.set(request, n + 1);
        const turn = script[n];
        assert.ok(turn, `"${request}" has no turn ${n + 1}`);
        const reply = turn(req);
        // Ids from the turn, so two runs of one script give the same replies.
        return { ...reply, calls: reply.calls.map((c, i) => ({ ...c, id: `t${n + 1}.${i}` })) };
      },
    },
  ]);
}

type Page = Pick<Observation, 'url' | 'title' | 'text' | 'elements'>;
const home: Page = { url: 'https://shop.test/', title: 'Shop', text: 'Welcome', elements: [{ ref: 'e1', role: 'link', name: 'About' }] };
const about: Page = { url: 'https://shop.test/about', title: 'About', text: 'We sell things', elements: [{ ref: 'e2', role: 'link', name: 'Home' }] };
// A sign-in wall: the supervisor asks the person to sign in (a CAPTCHA now goes to the captcha tool first).
const captcha: Page = { url: 'https://shop.test/wall', title: 'Sign in', text: 'Log in to continue', elements: [{ ref: 'e1', role: 'textbox', name: 'Password', type: 'password' }] };

/** Each session starts on `home`; navigate goes where asked, clicking e1 opens `about`, a click on e9 fails. */
function fakeBrowser(onSession?: (sessionId: string) => void): BrowserProvider {
  return {
    name: 'fake',
    async open() {
      onSession?.('session-1');
      let page = home;
      return {
        async observe() {
          return { ...page, fp: JSON.stringify(page), tabCount: 1, scrollY: 0 };
        },
        async act(action: Action) {
          if (action.tool === 'navigate') page = action.url.endsWith('/wall') ? captcha : action.url.endsWith('/about') ? about : home;
          if (action.tool === 'click' && action.ref === 'e9') return { ok: false, errorClass: 'stale_ref', message: 'e9 is gone' };
          if (action.tool === 'click' && action.ref === 'e1') page = about;
          return { ok: true };
        },
        async close() {},
      };
    },
  };
}

const byName = (spans: SpanRecord[], kind: SpanRecord['kind'], name: string): SpanRecord => {
  const found = spans.find((s) => s.kind === kind && s.name === name);
  assert.ok(found, `no ${kind} span "${name}" in ${spans.map((s) => `${s.kind}:${s.name}`).join(', ')}`);
  return found;
};
const childrenOf = (spans: SpanRecord[], parent: SpanRecord) => spans.filter((s) => s.parentSpanId === parent.spanId);

// ---------- the agent tree ----------

describe('the agent tree', () => {
  test('a crew of three levels is one trace: each agent a task span under the one that started it, with its own model calls and browser', async () => {
    const monitor = await monitorOn();
    const router = monitor.router(
      scriptedRouter({
        'find the shows': [() => team('start', { agent: 'subordinate', name: 'Dune lead', task: 'find the Dune shows' }), () => team('wait'), () => say('Dune at 7pm, row K is free.')],
        'find the Dune shows': [() => team('start', { agent: 'worker', name: 'Dune 7pm', task: 'check the 7pm show' }), () => team('wait'), () => say('7pm: row K is free')],
        'check the 7pm show': [() => call('click', { ref: 'e1' }), () => say('row K is free')],
      }),
    );
    // As the service wires it: the provider tells its session id, which lands on the engine span that opened it.
    const browser = monitor.browser(fakeBrowser((sessionId) => monitor.telemetry.annotate({ sessionId })), { proxies: false });
    const crew = createCrew({ tools: createRegistry([{ ...clickTool(), levels: ['worker'] }]), model: chatOn(router, choice), telemetry: monitor.telemetry });

    const session = await monitor.telemetry.inTrace('run-1', async () => crew.start('find the shows', { browser, slug: 'IMAX run' }));
    assert.deepEqual(await session.result(), { kind: 'done', answer: 'Dune at 7pm, row K is free.' });
    await monitor.flush();

    const spans = await monitor.store.listSpans('run-1');
    const root = byName(spans, 'task', 'imax-run');
    const lead = byName(spans, 'task', 'dune-lead');
    const worker = byName(spans, 'task', 'dune-7pm');
    assert.deepEqual([root.parentSpanId, root.agent, root.attrs.role, root.attrs.level], [null, '/imax-run', 'orchestrator', 1]);
    assert.deepEqual([lead.parentSpanId, lead.agent, lead.attrs.role, lead.attrs.level], [root.spanId, '/imax-run/dune-lead', 'subordinate', 2]);
    assert.deepEqual([worker.parentSpanId, worker.agent, worker.attrs.role, worker.attrs.level], [lead.spanId, '/imax-run/dune-lead/dune-7pm', 'worker', 3]);
    assert.ok(spans.every((s) => s.traceId === 'run-1'), 'every span is in the one trace');

    // Each agent's turns and model calls are its own, under its task span.
    for (const [agent, turns] of [[root, 3], [lead, 3], [worker, 2]] as const) {
      const own = childrenOf(spans, agent).filter((s) => s.kind === 'turn');
      assert.deepEqual(own.map((t) => t.name), Array.from({ length: turns }, (_, i) => `turn ${i + 1}`));
      for (const t of own) {
        const llm = childrenOf(spans, t).find((s) => s.kind === 'llm');
        assert.ok(llm, `${agent.agent} ${t.name} has its model call`);
        assert.deepEqual([llm.agent, llm.name, llm.model, llm.providerId], [agent.agent, 'loop', 'claude-opus-5-5', 'fake']);
        assert.deepEqual(llm.tokens, { input: 200, output: 80, cacheRead: 1_000, cacheWrite: 0 });
        assert.ok(llm.costUsd !== null && llm.costUsd > 0, 'priced from the Anthropic table');
      }
    }
    // Only the worker has browser tools, so only the worker opens a browser.
    const opens = spans.filter((s) => s.kind === 'engine' && s.name === 'open');
    assert.deepEqual(opens.map((s) => [s.parentSpanId, s.attrs.provider, s.attrs.proxies, s.attrs.sessionId]), [[worker.spanId, 'fake', false, 'session-1']]);
    assert.ok(childrenOf(spans, worker).some((s) => s.kind === 'engine' && s.name === 'close'));

    const summary = summarize({ traceId: 'run-1', spans, task: null, now: Date.now() });
    assert.deepEqual([summary.agents, summary.turns, summary.llmCalls, summary.toolCalls, summary.status, summary.goal], [3, 8, 8, 5, 'done', 'imax-run']);
    assert.equal(Object.values(summary.layerMs).reduce((a, b) => a + b, 0), summary.workMs);
    assert.equal(summary.tokens.cacheRead, 8_000);

    // The report prints the tree with each agent's role, and a line per agent indented by its level.
    const report = await buildReport(monitor.store, 'last');
    assert.match(report, /^Trace run-1 {2}"imax-run"/);
    assert.match(report, /^ +\S+ {6}task dune-7pm +\S+ {2}\[worker\] {2}done$/m);
    assert.match(report, /^ {6}worker +dune-7pm .* 2 turns {2}2 model calls {2}1 actions {2}in 400 cached 2\.0k out 160 {2}\$/m);
  });

  test('a supervisor warning is an anomaly span, and the wait on the person it asks is a wait span after it', async () => {
    const monitor = await monitorOn();
    const router = monitor.router(scriptedRouter({ 'open the wall': [() => call('navigate', { url: 'https://shop.test/wall' }), () => say('blocked')] }));
    const agent = new BrowsyAgent(spec({ model: chatOn(router, choice), tools: [navigateTool()] }), { telemetry: monitor.telemetry });
    const session = agent.start('open the wall', { browser: monitor.browser(fakeBrowser()), slug: 'wall' });
    assert.equal((await session.result()).kind, 'needs_you');
    session.send('solved it');
    assert.deepEqual(await session.result(), { kind: 'done', answer: 'blocked' });
    await monitor.flush();

    const spans = await monitor.store.listSpans(session.id);
    const anomaly = byName(spans, 'anomaly', 'blocked');
    const wait = byName(spans, 'wait', 'question');
    const turn1 = byName(spans, 'turn', 'turn 1');
    assert.deepEqual([anomaly.parentSpanId, anomaly.layer, anomaly.attrs.severity, anomaly.attrs.remedy, anomaly.site], [turn1.spanId, 'runner', 'high', 'ask_user', 'shop.test']);
    assert.deepEqual(anomaly.attrs.evidence, { kind: 'login_wall', title: 'Sign in', url: 'https://shop.test/wall' });
    assert.deepEqual([wait.parentSpanId, wait.layer], [turn1.spanId, 'owner']);
    assert.ok(wait.startedAt >= anomaly.startedAt);
    assert.equal(summarize({ traceId: session.id, spans, task: null, now: Date.now() }).anomalies, 1);
  });
});

describe('a model that makes its own requests', () => {
  test('ClaudeModel wrapped by the monitor: each call is a model span under the agent\'s turn, with tokens and cost', async () => {
    const provider = await fakeProvider();
    try {
      const monitor = await monitorOn();
      provider.reply({ content: [{ type: 'text', text: 'Row K is free.' }], stop_reason: 'end_turn', usage: { input_tokens: 200, cache_read_input_tokens: 1_000, output_tokens: 80 } });
      const model = monitor.model(new ClaudeModel({ apiKey: fakeKey(), baseUrl: provider.base, model: 'claude-opus-5-5' }), 'anthropic');
      const session = new BrowsyAgent(spec({ model }), { telemetry: monitor.telemetry }).start('check the 7pm show', { slug: 'seats' });
      assert.deepEqual(await session.result(), { kind: 'done', answer: 'Row K is free.' });
      await monitor.flush();

      const spans = await monitor.store.listSpans(session.id);
      const llm = byName(spans, 'llm', 'loop');
      assert.deepEqual([llm.parentSpanId, llm.agent, llm.model, llm.providerId, llm.attrs.stop], [byName(spans, 'turn', 'turn 1').spanId, '/seats', 'claude-opus-5-5', 'anthropic', 'end']);
      assert.deepEqual(llm.tokens, { input: 200, output: 80, cacheRead: 1_000, cacheWrite: 0 });
      assert.ok(llm.costUsd !== null && llm.costUsd > 0);
      const payload = await monitor.store.getPayload(llm.spanId);
      assert.match(JSON.stringify(payload?.output), /Row K is free\./);
    } finally {
      provider.close();
    }
  });
});

describe('watching spans', () => {
  test('onSpan hands a listener each span as it is recorded; a listener that throws changes nothing, and one that left hears no more', async () => {
    const monitor = await monitorOn();
    const heard: string[] = [];
    monitor.onSpan(() => {
      throw new Error('a broken watcher');
    });
    const leave = monitor.onSpan((span) => void heard.push(`${span.kind}:${span.name}`));
    const run = (slug: string) => new BrowsyAgent(spec({ model: chatOn(monitor.router(scriptedRouter({ go: [() => say('ok')] })), choice) }), { telemetry: monitor.telemetry }).start('go', { slug });
    const first = run('first');
    assert.deepEqual(await first.result(), { kind: 'done', answer: 'ok' });
    await monitor.flush();
    assert.deepEqual(heard, ['llm:loop', 'turn:turn 1', 'task:first']);
    assert.equal((await monitor.store.listSpans(first.id)).length, 3, 'the spans are stored all the same');
    leave();
    await run('second').result();
    assert.equal(heard.length, 3);
  });
});

// ---------- trace totals ----------

describe('trace totals', () => {
  const at = Date.UTC(2026, 11, 21, 9, 0);
  const span = (over: Partial<SpanRecord>): SpanRecord => ({
    spanId: over.name ?? 'x', traceId: 't', parentSpanId: null, kind: 'turn', layer: 'runner', name: 'x', agent: 'a', phase: 'answer', status: 'ok', error: null,
    startedAt: at, durationMs: 0, selfMs: 0, model: null, providerId: null, tokens: null, costUsd: null, site: null, attrs: {}, hasPayload: false, ...over,
  });

  test('times the wait, the first update and the answer from the spans, and splits a span between its layer and the store', () => {
    const spans = [
      span({ name: 'in', kind: 'channel.in', layer: 'channel', durationMs: 300, selfMs: 100, attrs: { channel: 'telegram' } }),
      span({ name: 'ack', kind: 'channel.out', layer: 'channel', parentSpanId: 'in', startedAt: at + 100, durationMs: 200, selfMs: 200 }),
      span({ name: 'root', kind: 'task', startedAt: at + 50, durationMs: 10_000, selfMs: 1_000, attrs: { role: 'orchestrator', codeVersion: 'v1', storeMs: 400 } }),
      span({ name: 'question', kind: 'channel.out', layer: 'channel', parentSpanId: 'root', startedAt: at + 2_000, durationMs: 100, selfMs: 100 }),
      span({ name: 'ask_user', kind: 'wait', layer: 'owner', parentSpanId: 'root', startedAt: at + 2_100, durationMs: 5_000, selfMs: 5_000 }),
      span({ name: 'llm', kind: 'llm', layer: 'ai', parentSpanId: 'root', startedAt: at + 7_200, durationMs: 2_000, selfMs: 2_000, tokens: { input: 10, output: 5, cacheRead: 90, cacheWrite: 0 }, costUsd: 0.5 }),
      span({ name: 'answer', kind: 'channel.out', layer: 'channel', startedAt: at + 10_100, durationMs: 400, selfMs: 400 }),
    ].map((s) => (s.kind === 'channel.out' ? { ...s, name: 'send', spanId: s.name } : s));
    const s = summarize({ traceId: 't', spans, task: null, now: at + 60_000 });
    assert.deepEqual([s.startedAt, s.queueMs, s.firstUpdateMs, s.answerMs, s.endedAt, s.wallMs], [at, 50, 2_100, 10_500, at + 10_500, 10_500]);
    assert.deepEqual([s.ownerWaitMs, s.waits, s.costUsd, s.channel, s.codeVersion], [5_000, 1, 0.5, 'telegram', 'v1']);
    assert.deepEqual(s.layerMs, { channel: 800, ai: 2_000, tools: 0, store: 400, owner: 5_000, runner: 600 });
    assert.equal(s.workMs, 8_800);
  });
});

// ---------- the service path: a Telegram message, the runner, the answer ----------

function fakeChannel() {
  const sent: Array<{ to: ChannelRef; text: string }> = [];
  let next = 100;
  const channel: Channel = {
    async run() {},
    async send(to, text) {
      sent.push({ to, text });
      return { messageId: next++ };
    },
    async openThread() {
      return undefined;
    },
  };
  return { channel, sent };
}

/** The smallest crew: one agent that takes the request and browses itself. */
const soloAgent = (monitor: Monitor, router: ReturnType<typeof scriptedRouter>): BrowsyAgent =>
  new BrowsyAgent(spec({ name: 'orchestrator', level: 'orchestrator', model: chatOn(router, choice), tools: [clickTool()] }), { telemetry: monitor.telemetry });

async function service(monitor: Monitor) {
  const store = monitor.events(openStore({ defaults: { lead: choice, judge: choice } }));
  const router = monitor.router(scriptedRouter({ 'Find the about page': [() => call('click', { ref: 'e1' }), () => say('It says we sell things.')] }));
  const runner = createRunner({ store, browser: monitor.browser(fakeBrowser()), agent: () => soloAgent(monitor, router), telemetry: monitor.telemetry });
  const { channel, sent } = fakeChannel();
  const traced = monitor.channel(channel);
  const judge = { whichTask: async () => ({ confidence: 0 }), nameTask: async () => 'About page', splitTasks: async (text: string) => [text] };
  const gateway = createGateway({ store, channel: traced, control: runner, judge, router, newId: () => 'task-1' as TaskId });
  const handle = monitor.inbound(gateway.handle, store);
  const message = (text: string, messageId: number): Inbound => ({ channel: { kind: 'telegram', chatId: 7 }, messageId, text });
  return { store, runner, sent, handle, message, gateway };
}

describe('the service path', () => {
  test('a message that starts a task joins its trace; the answer going out is its last span', async () => {
    const monitor = await monitorOn();
    const s = await service(monitor);
    await s.handle(s.message('Find the about page', 1));
    await s.runner.idle();
    await new Promise((r) => setTimeout(r, 20));
    await s.handle(s.message('/tasks', 2));
    await monitor.flush();
    s.gateway.dispose();

    const spans = await monitor.store.listSpans('task-1');
    const inbound = byName(spans, 'channel.in', 'telegram');
    assert.deepEqual([inbound.parentSpanId, inbound.agent, inbound.attrs.routing, inbound.attrs.chars], [null, 'system', 'started_task', 'Find the about page'.length]);
    assert.ok(!JSON.stringify(inbound.attrs).includes('about page'), 'never the text');
    const root = spans.find((s) => s.kind === 'task' && s.parentSpanId === null);
    assert.ok(root);
    assert.deepEqual([root.agent, root.attrs.role, root.attrs.codeVersion], ['/about-page', 'orchestrator', 'test']);
    const sends = spans.filter((s) => s.kind === 'channel.out' && s.name === 'send').sort((a, b) => a.startedAt - b.startedAt);
    // The task message goes out when the task's first browser opens, inside the task; the answer after it ended.
    assert.equal(sends.length, 2);
    assert.ok((sends[0]?.startedAt ?? 0) >= root.startedAt);
    assert.ok((sends[1]?.startedAt ?? 0) >= root.startedAt + root.durationMs);
    assert.deepEqual(s.sent.slice(0, 2).map((m) => m.text), ['New task: I am opening a browser for this. Reply to this message to add to it, or send /stop to stop it.', 'It says we sell things.']);

    const stored = await monitor.store.getSummary('task-1');
    assert.ok(stored, 'a summary was written when the task ended');
    const summary = summarize({ traceId: 'task-1', spans, task: { id: 'task-1', request: 'Find the about page', channel: 'telegram', status: 'done', createdAt: inbound.startedAt + 1 }, now: Date.now() });
    assert.equal(summary.channel, 'telegram');
    assert.ok(summary.answerMs !== null && summary.answerMs >= (summary.firstUpdateMs ?? 0));
    assert.equal(summary.startedAt, inbound.startedAt);
    assert.equal(Object.values(summary.layerMs).reduce((a, b) => a + b, 0), summary.workMs);
    assert.ok(summary.layerMs.store > 0 || spans.some((x) => Number(x.attrs.storeCalls ?? 0) > 0), 'the event log time is charged');

    // A message that starts no task is its own trace.
    const all = await monitor.store.querySpans({ from: 0, to: Date.now() + 1, kinds: ['channel.in'], limit: 10 });
    const command = all.find((x) => x.attrs.command === '/tasks');
    assert.ok(command && command.traceId !== 'task-1');
    assert.equal(command.attrs.routing, 'replied');
  });

  test('a task started from the queue, when the one before it ends, is its own trace, not part of the one before', async () => {
    const monitor = await monitorOn();
    const store = monitor.events(openStore({ defaults: { lead: choice, judge: choice } }));
    const router = monitor.router(scriptedRouter({ 'first job': [() => say('1')], 'second job': [() => say('2')] }));
    const runner = createRunner({ store, browser: monitor.browser(fakeBrowser()), agent: () => soloAgent(monitor, router), maxConcurrent: 1, telemetry: monitor.telemetry });
    for (const [id, request] of [['q1', 'first job'], ['q2', 'second job']] as const) {
      store.append({ type: 'task.created', taskId: id as TaskId, title: id, request, channel: { kind: 'telegram', chatId: 1 }, model: choice });
      runner.start(id as TaskId);
    }
    await runner.idle();
    await monitor.flush();
    for (const id of ['q1', 'q2']) {
      const roots = (await monitor.store.listSpans(id)).filter((s) => s.parentSpanId === null);
      assert.deepEqual(roots.map((s) => [s.kind, s.agent]), [['task', `/${id}`]]);
    }
  });

  test('with monitoring off the same run records the same events, and every wrapper is the part itself', async () => {
    const run = async (monitor: Monitor) => {
      const s = await service(monitor);
      await s.handle(s.message('Find the about page', 1));
      await s.runner.idle();
      await new Promise((r) => setTimeout(r, 20));
      s.gateway.dispose();
      // Times differ from run to run; everything else must not.
      const events = s.store.events().map(({ ts: _ts, ...rest }) => rest);
      return { events, sent: s.sent.map((m) => m.text) };
    };
    const off = await createMonitor({ env: { MONITOR: 'off' }, dataDir: 'unused' });
    const browser = fakeBrowser();
    assert.equal(off.browser(browser), browser);
    assert.equal(off.store, null);
    const on = await monitorOn();
    const withOff = await run(off);
    const withOn = await run(on);
    assert.deepEqual(withOn, withOff);
    assert.deepEqual(withOff.events.flatMap((e) => (e.type === 'step.tool' || e.type === 'task.done' ? [e.type] : [])), ['step.tool', 'task.done']);
  });
});
