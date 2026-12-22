// CATScan's screens on the panel: the web/ build served at /monitor, its routes answered with
// index.html, the read API under /monitor/api left alone, and a clear page when nothing is built.
// Then the screens' own reading of that API: a recorded three-level run, served from its folder,
// parsed at the client boundary and laid out as the Trace screen's agent rows.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startPanel } from '../src/panel/server.ts';
import { openStore } from '../src/store.ts';
import type { ModelChoice, ModelReply, ModelRequest, Role } from '../src/contracts.ts';
import type { MonitorApi } from '../src/monitor/http/router.ts';
import { createMonitor } from '../src/monitor/index.ts';
import { createMemoryTelemetry } from '../src/monitor/store/memory.ts';
import { servePanel } from '../web/scripts/panel.ts';
import { anomalyOf, parseRunning, parseSpanDetail, parseTraceDetail, parseTraces, promptOf } from '../web/src/api/parse.ts';
import { agentRows } from '../web/src/lib/agents.ts';

const DEFAULTS: Record<Role, ModelChoice> = {
  lead: { endpoint: 'anthropic', model: 'claude-big' },
  judge: { endpoint: 'anthropic', model: 'claude-small' },
};
const INDEX = '<!doctype html><title>CATScan</title><div id="root"></div>';
const SCRIPT = 'console.log("screens");';

/** A build folder like `vite build` writes, with a file beside it that must never be served. */
function build(t: { after(fn: () => void): void }): string {
  const root = mkdtempSync(join(tmpdir(), 'browsy-web-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dist = join(root, 'dist');
  mkdirSync(join(dist, 'assets'), { recursive: true });
  writeFileSync(join(dist, 'index.html'), INDEX);
  writeFileSync(join(dist, 'assets', 'index-abc123.js'), SCRIPT);
  writeFileSync(join(root, 'secret.txt'), 'outside the build');
  return dist;
}

async function panel(t: { after(fn: () => Promise<void>): void }, screens: string) {
  const asked: string[] = [];
  const monitor: MonitorApi = async (_req, res, path) => {
    asked.push(path);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ from: 'monitor api', path }));
  };
  const server = await startPanel({
    store: openStore({ defaults: DEFAULTS }),
    control: { start() {}, deliver() {}, stop() {} },
    router: { endpoints: () => [] },
    port: 0,
    monitor,
    screens,
  });
  t.after(() => server.close());
  return { url: server.url, asked };
}

test('/monitor serves the built page and its assets', async (t) => {
  const { url } = await panel(t, build(t));
  for (const path of ['/monitor', '/monitor/']) {
    const res = await fetch(url + path);
    assert.equal(res.status, 200, path);
    assert.match(res.headers.get('content-type') ?? '', /^text\/html/);
    assert.equal(await res.text(), INDEX);
  }
  const script = await fetch(url + '/monitor/assets/index-abc123.js');
  assert.equal(script.status, 200);
  assert.match(script.headers.get('content-type') ?? '', /^text\/javascript/);
  assert.match(script.headers.get('cache-control') ?? '', /immutable/);
  assert.equal(await script.text(), SCRIPT);
});

test('a screen address under /monitor gets index.html; a missing asset is a 404', async (t) => {
  const { url } = await panel(t, build(t));
  for (const path of ['/monitor/traces', '/monitor/traces/imax-2026-12-21T11-30-02-501Z?span=abc']) {
    const res = await fetch(url + path);
    assert.equal(res.status, 200, path);
    assert.equal(await res.text(), INDEX, path);
  }
  assert.equal((await fetch(url + '/monitor/assets/gone-123.js')).status, 404);
});

test('/monitor/api still goes to the read API, never to the page', async (t) => {
  const { url, asked } = await panel(t, build(t));
  const res = await fetch(url + '/monitor/api/traces?from=0');
  assert.deepEqual(await res.json(), { from: 'monitor api', path: '/traces' });
  assert.deepEqual(asked, ['/traces']);
});

test('nothing outside the build folder is served', async (t) => {
  const { url } = await panel(t, build(t));
  for (const path of ['/monitor/..%2Fsecret.txt', '/monitor/assets/..%2F..%2Fsecret.txt']) {
    const res = await fetch(url + path);
    assert.notEqual(await res.text(), 'outside the build', path);
  }
});

test('without a build, /monitor says how to build it and the panel keeps working', async (t) => {
  const { url } = await panel(t, join(tmpdir(), 'browsy-web-not-built', 'dist'));
  const res = await fetch(url + '/monitor/traces');
  assert.equal(res.status, 503);
  assert.match(await res.text(), /cd web &amp;&amp; npm install &amp;&amp; npm run build/);
  assert.equal((await fetch(url + '/api/state')).status, 200);
  assert.deepEqual(await (await fetch(url + '/monitor/api/traces')).json(), { from: 'monitor api', path: '/traces' });
});

// ---------- the screens' client on a recorded run ----------

const OPUS: ModelChoice = { endpoint: 'anthropic', model: 'claude-opus-5-5' };

/**
 * Records one request the way the service does (the monitor's own tracer and model tap, on the file
 * store): an orchestrator, one subordinate under it and one worker under that, each agent with one
 * turn of one model call and one click; the worker also gets a supervisor warning.
 */
async function recordRun(dataDir: string): Promise<void> {
  const monitor = await createMonitor({ env: { MONITOR: 'on' }, dataDir, codeVersion: 'test' });
  const { telemetry } = monitor;
  const reply: ModelReply = { text: '', calls: [{ id: 'c1', name: 'click', args: { ref: 'e1' } }], usage: { input: 3_000, output: 100, cached: 2_000 }, stop: 'tool' };
  const model = monitor.router({ complete: async (_choice: ModelChoice, _req: ModelRequest) => reply });
  const agent = (name: string, under: () => Promise<void> = async () => undefined) =>
    telemetry.span({ kind: 'task', name, agent: name, taskId: name }, async (task) => {
      task.payload({ input: { request: `Do ${name}` }, output: { kind: 'done', answer: `${name} is done` } });
      task.set({ outcome: 'done' });
      await telemetry.span({ kind: 'turn', name: 'turn 1' }, async () => {
        await model.complete(OPUS, { system: 'You are Browsy.', tools: [{ name: 'click', description: 'Click an element', schema: {} }], messages: [{ role: 'user', text: `Task: Do ${name}` }] });
        await telemetry.span({ kind: 'tool', name: 'click', site: 'films.test', attrs: { label: 'link "Showtimes"' } }, async (tool) => {
          tool.payload({ input: { tool: 'click', ref: 'e1' }, output: { ok: true } });
        });
      });
      await under();
    });
  await telemetry.trace({ traceId: 'three-films', name: 'Three films', agent: 'Three films' }, () =>
    agent('Dune lead', () =>
      agent('Dune 7:00p', async () => {
        const at = Date.now();
        telemetry.record({ kind: 'anomaly', name: 'loop', startedAt: at, endedAt: at, site: 'films.test', attrs: { severity: 'warn', remedy: 'course_correct', step: 1, evidence: { url: 'https://films.test/' } } });
      }),
    ),
  );
  await monitor.stop();
}

async function recorded(t: { after(fn: () => void | Promise<void>): void }) {
  const dataDir = mkdtempSync(join(tmpdir(), 'browsy-web-run-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  await recordRun(dataDir);
  const server = await servePanel({ dataDir, port: 0, screens: build(t) });
  t.after(() => server.close());
  const get = async (path: string): Promise<unknown> => (await fetch(`${server.url}/monitor/api${path}`)).json();
  return { get };
}

test("the screens read a recorded run from its folder: the list, then the trace's agents in three levels with their tokens and cost", async (t) => {
  const { get } = await recorded(t);
  const list = parseTraces(await get('/traces?from=0'));
  assert.deepEqual(list.items.map((s) => [s.traceId, s.goal, s.agents, s.anomalies]), [['three-films', 'Three films', 3, 1]]);

  const trace = parseTraceDetail(await get('/traces/three-films'));
  const rows = agentRows(trace.spans);
  assert.deepEqual(
    rows.map((r) => [r.span.agent, r.role, r.level, r.turns, r.llmCalls, r.actions]),
    [
      ['Three films', 'orchestrator', 1, 0, 0, 0],
      ['Dune lead', 'subordinate', 2, 1, 1, 1],
      ['Dune 7:00p', 'worker', 3, 1, 1, 1],
    ],
  );
  // Fresh input and cache reads apart, per agent; the rows add up to the trace's own totals.
  assert.deepEqual(rows[1]?.tokens, { input: 1_000, output: 100, cacheRead: 2_000, cacheWrite: 0 });
  assert.ok((rows[1]?.costUsd ?? 0) > 0);
  const sum = (f: (r: (typeof rows)[number]) => number) => rows.reduce((n, r) => n + f(r), 0);
  assert.equal(sum((r) => r.tokens.input), trace.summary.tokens.input);
  assert.ok(Math.abs(sum((r) => r.costUsd) - trace.summary.costUsd) < 1e-9);
  for (const layer of ['ai', 'tools', 'runner'] as const) assert.equal(sum((r) => r.layerMs[layer]), trace.summary.layerMs[layer], layer);
});

test("a selected span's input and result, a model call's prompt and a warning come through the client boundary", async (t) => {
  const { get } = await recorded(t);
  const { spans } = parseTraceDetail(await get('/traces/three-films'));
  const detail = async (pick: (s: (typeof spans)[number]) => boolean) => {
    const span = spans.find(pick);
    assert.ok(span);
    return parseSpanDetail(await get(`/spans/${span.spanId}`));
  };

  const worker = await detail((s) => s.kind === 'task' && s.agent === 'Dune 7:00p');
  assert.deepEqual([worker.payload?.input, worker.payload?.output], [{ request: 'Do Dune 7:00p' }, { kind: 'done', answer: 'Dune 7:00p is done' }]);

  const click = await detail((s) => s.kind === 'tool');
  assert.deepEqual([click.payload?.input, click.payload?.output], [{ tool: 'click', ref: 'e1' }, { ok: true }]);

  // Name the agent: the first llm span in list order is not fixed when start times tie.
  const call = await detail((s) => s.kind === 'llm' && s.agent === 'Dune lead');
  assert.deepEqual(promptOf(call.payload?.input), { system: 'You are Browsy.', tools: ['click'], messages: [{ role: 'user', text: 'Task: Do Dune lead', calls: [] }] });

  const warning = spans.find((s) => s.kind === 'anomaly');
  assert.ok(warning);
  assert.deepEqual(anomalyOf(warning), { type: 'loop', severity: 'warn', remedy: 'course_correct', step: 1, site: 'films.test', evidence: { url: 'https://films.test/' } });
});

test('an answer in a shape the screens do not know is refused, naming the field', async (t) => {
  const { get } = await recorded(t);
  const trace = (await get('/traces/three-films')) as { spans: Array<Record<string, unknown>> };
  const first = trace.spans[0];
  assert.ok(first);
  first.kind = 'helper';
  assert.throws(() => parseTraceDetail(trace), /trace\.spans\[0\]\.kind should be one of .*task.* and is "helper"/);
  assert.throws(() => parseTraces({ items: [{ traceId: 'x' }], nextCursor: null }), /traces\.items\[0\]\.taskId/);
});

test('the viewer refuses a folder with no recorded spans, and leaves it as it was', async (t) => {
  const empty = mkdtempSync(join(tmpdir(), 'browsy-web-empty-'));
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  await assert.rejects(servePanel({ dataDir: empty, port: 0 }), /No recorded spans/);
  assert.deepEqual(readdirSync(empty), []);
});

test('the shell learns which trace is running now and can open it, and that none is once it ends', async (t) => {
  const monitor = await createMonitor({ env: { MONITOR: 'on' }, dataDir: tmpdir(), codeVersion: 'test', store: createMemoryTelemetry() });
  t.after(() => monitor.stop());
  const server = await startPanel({
    store: openStore({ defaults: DEFAULTS }),
    control: { start() {}, deliver() {}, stop() {} },
    router: { endpoints: () => [] },
    port: 0,
    monitor: monitor.api,
    screens: build(t),
  });
  t.after(() => server.close());
  const running = async () => parseRunning(await (await fetch(`${server.url}/monitor/api/overview`)).json());

  assert.equal(await running(), null);
  await monitor.telemetry.trace({ traceId: 'live-run', name: 'Three films' }, async () => {
    assert.equal(await running(), 'live-run');
    // The link the shell shows opens: the trace so far, marked as still running, its root included while it runs.
    await monitor.telemetry.span({ kind: 'turn', name: 'turn 1' }, async () => undefined);
    await monitor.flush();
    const trace = parseTraceDetail(await (await fetch(`${server.url}/monitor/api/traces/live-run`)).json());
    assert.deepEqual([trace.live, trace.spans.map((s) => [s.name, s.attrs.open === true])], [true, [['Three films', true], ['turn 1', false]]]);
  });
  assert.equal(await running(), null);
});
