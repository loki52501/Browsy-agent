// CATScan on Browsy's real parts: the agent loop, runner, gateway and taps, with a scripted model and a
// fake browser. One request with several agents is one trace whose task spans form the agent tree.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { runTask } from '../src/agent/loop.ts';
import type { Action, BrowserProvider, Channel, ChannelRef, EventBody, Inbound, Inbox, ModelReply, ModelRequest, Observation, Task, TaskId } from '../src/contracts.ts';
import { createGateway } from '../src/gateway.ts';
import { createRouter } from '../src/models/router.ts';
import { createMonitor, type Monitor } from '../src/monitor/index.ts';
import type { SpanRecord } from '../src/monitor/model.ts';
import { createMemoryTelemetry } from '../src/monitor/store/memory.ts';
import { summarize } from '../src/monitor/summary.ts';
import { buildReport } from '../scripts/monitor-report.ts';
import { traceTaskDeps } from '../src/monitor/taps/task.ts';
import { createRunner } from '../src/runner.ts';
import { openStore } from '../src/store.ts';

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

/** A router whose one endpoint plays each agent's script, chosen by the agent's task request. */
function scriptedRouter(scripts: Record<string, Array<(req: ModelRequest) => ModelReply>>) {
  const turns = new Map<string, number>();
  return createRouter([
    {
      name: 'fake',
      kind: 'anthropic',
      contextTokens: 100_000,
      async complete(_model, req) {
        const first = req.messages[0];
        const request = first && first.role === 'user' ? (/^Task: (.*)$/m.exec(first.text)?.[1] ?? '') : '';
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
const captcha: Page = { url: 'https://shop.test/wall', title: 'Just a moment...', text: 'Checking your browser', elements: [] };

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

const answers = (...texts: string[]): Inbox => ({
  drain: () => [],
  next: async () => texts.shift() ?? 'go on',
});

function task(id: string, request: string): Task {
  return { id: id as TaskId, title: id, request, channel: { kind: 'telegram', chatId: 1 }, status: 'running', model: { endpoint: 'fake', model: 'claude-opus-5-5' }, steps: 0, createdAt: Date.now(), updatedAt: Date.now() };
}

const byName = (spans: SpanRecord[], kind: SpanRecord['kind'], name: string): SpanRecord => {
  const found = spans.find((s) => s.kind === kind && s.name === name);
  assert.ok(found, `no ${kind} span "${name}" in ${spans.map((s) => `${s.kind}:${s.name}`).join(', ')}`);
  return found;
};
const childrenOf = (spans: SpanRecord[], parent: SpanRecord) => spans.filter((s) => s.parentSpanId === parent.spanId);

// ---------- the agent tree ----------

describe('the agent tree', () => {
  test('an orchestrator, a subordinate it started and a worker started after the subordinate ended are one trace of three levels', async () => {
    const monitor = await monitorOn();
    const router = monitor.router(
      scriptedRouter({
        'find the shows': [() => call('navigate', { url: 'https://shop.test/about' }), () => call('done', { answer: '{"shows":["7pm"]}' })],
        'check the 7pm show': [() => call('click', { ref: 'e1' }), () => call('done', { answer: 'row K is free' })],
      }),
    );
    const agentDeps = (t: Task) =>
      traceTaskDeps(
        {
          task: t,
          complete: (req) => router.complete(t.model, req),
          // As the service wires Notte: the provider tells its session id, which lands on the engine span that opened it.
          browser: monitor.browser(fakeBrowser((sessionId) => monitor.telemetry.annotate({ sessionId })), { proxies: false }),
          emit: () => undefined,
          inbox: answers(),
          signal: new AbortController().signal,
          maxSteps: 10,
          contextTokens: 100_000,
        },
        monitor.telemetry,
      );

    const outcomes = await monitor.telemetry.trace({ traceId: 'run-1', name: 'IMAX run' }, async () => {
      const lead = await runTask(agentDeps(task('Dune lead', 'find the shows')));
      // The worker starts after the lead has ended, from the lead's findings.
      const worker = await monitor.telemetry.underAgent('Dune lead', () => runTask(agentDeps(task('Dune 7pm', 'check the 7pm show'))));
      return [lead, worker];
    });
    await monitor.flush();

    assert.deepEqual(outcomes.map((o) => o.kind), ['done', 'done']);
    const spans = await monitor.store.listSpans('run-1');
    const root = byName(spans, 'task', 'IMAX run');
    const lead = byName(spans, 'task', 'Dune lead');
    const worker = byName(spans, 'task', 'Dune 7pm');
    assert.deepEqual([root.parentSpanId, root.agent, root.attrs.role, root.attrs.level], [null, 'orchestrator', 'orchestrator', 1]);
    assert.deepEqual([lead.parentSpanId, lead.agent, lead.attrs.role, lead.attrs.level, lead.attrs.taskId], [root.spanId, 'Dune lead', 'subordinate', 2, 'Dune lead']);
    assert.deepEqual([worker.parentSpanId, worker.agent, worker.attrs.role, worker.attrs.level], [lead.spanId, 'Dune 7pm', 'worker', 3]);
    assert.ok(worker.startedAt >= lead.startedAt + lead.durationMs, 'the worker ran after its lead ended');
    assert.ok(spans.every((s) => s.traceId === 'run-1'), 'every span is in the one trace');

    // Each agent's turns, model calls and browser work are its own, under its task span.
    for (const agent of [lead, worker]) {
      const turns = childrenOf(spans, agent).filter((s) => s.kind === 'turn');
      assert.deepEqual(turns.map((t) => t.name), ['turn 1', 'turn 2']);
      for (const t of turns) {
        const llm = childrenOf(spans, t).find((s) => s.kind === 'llm');
        assert.ok(llm, `${agent.agent} ${t.name} has its model call`);
        assert.deepEqual([llm.agent, llm.name, llm.model, llm.providerId], [agent.agent, 'loop', 'claude-opus-5-5', 'fake']);
        assert.deepEqual(llm.tokens, { input: 200, output: 80, cacheRead: 1_000, cacheWrite: 0 });
        assert.ok(llm.costUsd !== null && llm.costUsd > 0, 'priced from the Anthropic table');
      }
      const open = childrenOf(spans, agent).find((s) => s.kind === 'engine' && s.name === 'open');
      assert.deepEqual([open?.attrs.provider, open?.attrs.proxies, open?.attrs.sessionId], ['fake', false, 'session-1']);
      assert.ok(childrenOf(spans, agent).some((s) => s.kind === 'engine' && s.name === 'close'));
    }

    const summary = summarize({ traceId: 'run-1', spans, task: null, now: Date.now() });
    assert.deepEqual([summary.agents, summary.turns, summary.llmCalls, summary.toolCalls, summary.status, summary.goal], [3, 4, 4, 2, 'done', 'IMAX run']);
    assert.equal(Object.values(summary.layerMs).reduce((a, b) => a + b, 0), summary.workMs);
    assert.equal(summary.tokens.cacheRead, 4_000);

    // The report prints the tree with each agent's role, and a line per agent indented by its level.
    const report = await buildReport(monitor.store, 'last');
    assert.match(report, /^Trace run-1 {2}"IMAX run"/);
    assert.match(report, /^ +\S+ {6}task Dune 7pm +\S+ {2}\[worker\] {2}done$/m);
    assert.match(report, /^ {6}worker +Dune 7pm .* 2 turns {2}2 model calls {2}1 actions {2}in 400 cached 2\.0k out 160 {2}\$/m);
  });

  test('a tool span carries what the action changed, its target, and ok or the error class; refusals and unknown tools are spans too', async () => {
    const monitor = await monitorOn();
    const router = monitor.router(
      scriptedRouter({
        'look around': [
          () => call('click', { ref: 'e1' }),
          () => call('click', { ref: 'e9' }),
          () => call('run_js', { code: 'a()\nb()\nc()\nd()\ne()\nf()' }),
          () => call('fly', {}),
          () => call('done', { answer: 'ok' }),
        ],
      }),
    );
    const t = task('look', 'look around');
    const events: EventBody[] = [];
    await runTask(traceTaskDeps({ task: t, complete: (req) => router.complete(t.model, req), browser: monitor.browser(fakeBrowser()), emit: (e) => void events.push(e), inbox: answers(), signal: new AbortController().signal, maxSteps: 10, contextTokens: 100_000 }, monitor.telemetry));
    await monitor.flush();
    const spans = await monitor.store.listSpans('look');
    // Order by turn: refusals start within the same millisecond, so start times can tie.
    const turnOf = (s: (typeof spans)[number]) => Number(spans.find((p) => p.spanId === s.parentSpanId)?.name.replace('turn ', ''));
    const tools = spans.filter((s) => s.kind === 'tool').sort((a, b) => turnOf(a) - turnOf(b));
    assert.ok(tools.every((s) => Number.isInteger(turnOf(s))));
    assert.deepEqual(
      tools.map((s) => [s.name, s.status, s.attrs.effect ?? null, s.attrs.ok ?? null, s.attrs.errorClass ?? null]),
      [
        ['click', 'ok', 'navigated', true, null],
        ['click', 'error', 'none', false, 'stale_ref'],
        ['run_js', 'blocked', null, null, null],
        ['fly', 'error', null, null, null],
      ],
    );
    const [clicked, failed, refused] = tools;
    assert.equal(clicked?.attrs.label, 'link "About"');
    assert.equal(clicked?.site, 'shop.test');
    assert.equal(failed?.error, 'stale_ref: e9 is gone');
    assert.match(refused?.error ?? '', /limited to 5 lines/);
    // The effect on the span is the step record's effect, as the event log has it.
    const records = events.filter((e): e is Extract<EventBody, { type: 'step.action' }> => e.type === 'step.action').map((e) => e.record.effect);
    assert.deepEqual(records, ['navigated', 'none']);
    // The browser's own work sits under the tool span.
    assert.ok(childrenOf(spans, clicked!).every((s) => s.kind === 'engine'));
  });

  test('a supervisor warning is an anomaly span, and the wait on the person it asks is a wait span after it', async () => {
    const monitor = await monitorOn();
    const router = monitor.router(scriptedRouter({ 'open the wall': [() => call('navigate', { url: 'https://shop.test/wall' }), () => call('done', { answer: 'blocked' })] }));
    const t = task('wall', 'open the wall');
    const events: EventBody[] = [];
    await runTask(traceTaskDeps({ task: t, complete: (req) => router.complete(t.model, req), browser: monitor.browser(fakeBrowser()), emit: (e) => void events.push(e), inbox: answers('solved it'), signal: new AbortController().signal, maxSteps: 10, contextTokens: 100_000 }, monitor.telemetry));
    await monitor.flush();
    const spans = await monitor.store.listSpans('wall');
    const anomaly = byName(spans, 'anomaly', 'blocked');
    const wait = byName(spans, 'wait', 'ask_user');
    const turn1 = byName(spans, 'turn', 'turn 1');
    assert.deepEqual([anomaly.parentSpanId, anomaly.layer, anomaly.attrs.severity, anomaly.attrs.remedy, anomaly.site], [turn1.spanId, 'runner', 'high', 'ask_user', 'shop.test']);
    assert.deepEqual(anomaly.attrs.evidence, { kind: 'captcha', title: 'Just a moment...', url: 'https://shop.test/wall' });
    assert.deepEqual([wait.parentSpanId, wait.layer, wait.attrs.answerChars], [turn1.spanId, 'owner', 'solved it'.length]);
    assert.ok(wait.startedAt >= anomaly.startedAt);
    // The event log still has the anomaly as an event, as before.
    assert.equal(events.filter((e) => e.type === 'anomaly').length, 1);
    assert.equal(summarize({ traceId: 'wall', spans, task: null, now: Date.now() }).anomalies, 1);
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

async function service(monitor: Monitor) {
  const choice = { endpoint: 'fake', model: 'claude-opus-5-5' };
  const store = monitor.events(openStore({ defaults: { lead: choice, judge: choice } }));
  const router = monitor.router(scriptedRouter({ 'Find the about page': [() => call('click', { ref: 'e1' }), () => call('done', { answer: 'It says we sell things.' })] }));
  const runner = createRunner({ store, router, browser: monitor.browser(fakeBrowser()), runTask, maxSteps: 10, telemetry: monitor.telemetry });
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
    assert.deepEqual([root.agent, root.attrs.role, root.attrs.codeVersion], ['About page', 'orchestrator', 'test']);
    const sends = spans.filter((s) => s.kind === 'channel.out' && s.name === 'send').sort((a, b) => a.startedAt - b.startedAt);
    // The acknowledgement goes out while the message is handled; the answer goes out after the task ended.
    assert.equal(sends.length, 2);
    assert.equal(sends[0]?.parentSpanId, inbound.spanId);
    assert.ok((sends[1]?.startedAt ?? 0) >= root.startedAt + root.durationMs);
    assert.deepEqual(s.sent.slice(0, 2).map((m) => m.text), ['About page\nNew task. Reply to this message to add to it, or send /stop to stop it.', 'About page\nIt says we sell things.']);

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
    const choice = { endpoint: 'fake', model: 'claude-opus-5-5' };
    const store = monitor.events(openStore({ defaults: { lead: choice, judge: choice } }));
    const router = monitor.router(scriptedRouter({ 'first job': [() => call('done', { answer: '1' })], 'second job': [() => call('done', { answer: '2' })] }));
    const runner = createRunner({ store, router, browser: monitor.browser(fakeBrowser()), runTask, maxSteps: 5, maxConcurrent: 1, telemetry: monitor.telemetry });
    for (const [id, request] of [['q1', 'first job'], ['q2', 'second job']] as const) {
      store.append({ type: 'task.created', taskId: id as TaskId, title: id, request, channel: { kind: 'telegram', chatId: 1 }, model: choice });
      runner.start(id as TaskId);
    }
    await runner.idle();
    await monitor.flush();
    for (const id of ['q1', 'q2']) {
      const roots = (await monitor.store.listSpans(id)).filter((s) => s.parentSpanId === null);
      assert.deepEqual(roots.map((s) => [s.kind, s.agent]), [['task', id]]);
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
      const events = s.store.events().map(({ ts: _ts, ...rest }) => (rest.type === 'step.model' ? { ...rest, ms: 0 } : rest));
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
    assert.ok(withOff.events.some((e) => e.type === 'task.done'));
  });
});
