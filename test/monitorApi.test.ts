// The CATScan read API over real HTTP, mounted on the panel at /monitor/api, on traces recorded by the
// real agent, runner and gateway with a scripted model and a fake browser.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { BrowsyAgent } from '../src/agent/agent.ts';
import type { Action, BrowserProvider, Channel, ModelReply, TaskId } from '../src/contracts.ts';
import { createGateway } from '../src/gateway.ts';
import { createRouter } from '../src/models/router.ts';
import type {
  AgentsResponse,
  ChannelsResponse,
  LiveEvent,
  ModelsResponse,
  OverviewResponse,
  SpanDetailResponse,
  StoreResponse,
  SystemResponse,
  ToolsResponse,
  TraceDetailResponse,
  TracesResponse,
} from '../src/monitor/api.ts';
import { createMonitor, type Monitor } from '../src/monitor/index.ts';
import { createMemoryTelemetry } from '../src/monitor/store/memory.ts';
import { startPanel } from '../src/panel/server.ts';
import { createRunner } from '../src/runner.ts';
import { openStore } from '../src/store.ts';
import { chatOn, navigateTool, spec } from './agentKit.ts';

const dir = mkdtempSync(join(tmpdir(), 'browsy-monitor-api-'));
let monitor: Monitor;
let panel: { url: string; close(): Promise<void> };
let base = '';

const usage = { input: 3_000, output: 100, cached: 2_000 };
const reply = (name: string, args: Record<string, unknown>): ModelReply => ({ text: '', calls: [{ id: `${name}-${JSON.stringify(args).length}`, name, args }], usage, stop: 'tool' });
const answer = (text: string): ModelReply => ({ text, calls: [], usage, stop: 'end' });

function browser(): BrowserProvider {
  return {
    name: 'fake',
    async open() {
      let url = 'https://shop.test/';
      return {
        async observe() {
          return { url, title: 'Shop', text: url, elements: [{ ref: 'e1', role: 'link', name: 'Next' }], fp: url, tabCount: 1, scrollY: 0 };
        },
        async act(action: Action) {
          if (action.tool === 'navigate') url = action.url;
          return { ok: true };
        },
        async close() {},
      };
    },
  };
}

async function get<T>(route: string, query: Record<string, string | number> = {}): Promise<T> {
  const qs = new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)])).toString();
  const res = await fetch(`${base}${route}${qs ? `?${qs}` : ''}`);
  assert.equal(res.status, 200, `${route}: ${await res.clone().text()}`);
  assert.match(res.headers.get('content-type') ?? '', /json/);
  return (await res.json()) as T;
}

before(async () => {
  monitor = await createMonitor({ env: {}, dataDir: dir, codeVersion: 'abc123', store: createMemoryTelemetry(), settings: () => ({ lead: 'fake:claude-opus-5-5' }) });
  const choice = { endpoint: 'fake', model: 'claude-opus-5-5' };
  const store = monitor.events(openStore({ defaults: { lead: choice, judge: choice } }));
  const turns = new Map<string, number>();
  const router = monitor.router(
    createRouter([
      {
        name: 'fake',
        kind: 'anthropic',
        contextTokens: 100_000,
        async complete(_model, req) {
          const first = req.messages[0];
          const key = first && first.role === 'user' ? first.text : '';
          const n = (turns.get(key) ?? 0) + 1;
          turns.set(key, n);
          return n === 1 ? reply('navigate', { url: key.includes('cats') ? 'https://cats.test/' : 'https://dogs.test/' }) : answer('found it');
        },
      },
    ]),
  );
  // One agent per request that browses itself: the smallest crew, on a model that calls through the monitored router.
  const agent = () =>
    new BrowsyAgent(spec({ name: 'orchestrator', level: 'orchestrator', instructions: 'You are Browsy.', model: chatOn(router, choice), tools: [navigateTool()] }), { telemetry: monitor.telemetry });
  const runner = createRunner({ store, browser: monitor.browser(browser()), agent, telemetry: monitor.telemetry });
  const channel: Channel = { run: async () => {}, send: async () => ({ messageId: 1 }), openThread: async () => undefined };
  let next = 0;
  const gateway = createGateway({ store, channel: monitor.channel(channel), control: runner, router, newId: () => `t${++next}` as TaskId });
  const handle = monitor.inbound(gateway.handle, store);
  await handle({ channel: { kind: 'telegram', chatId: 5 }, messageId: 1, text: 'find cats' });
  await handle({ channel: { kind: 'telegram', chatId: 6 }, messageId: 2, text: 'find dogs' });
  await runner.idle();
  await new Promise((r) => setTimeout(r, 30));
  await monitor.flush();
  gateway.dispose();
  panel = await startPanel({ store, control: runner, router, port: 0, monitor: monitor.api });
  base = `${panel.url}/monitor/api`;
});

after(async () => {
  await panel.close();
  await monitor.stop();
  rmSync(dir, { recursive: true, force: true });
});

describe('the read API', () => {
  test('overview: requests, cost and layers add up to the summaries and spans of the range', async () => {
    const o = await get<OverviewResponse>('/overview');
    assert.equal(o.requests, 2);
    assert.equal(o.doneRate, 1);
    assert.equal(o.answer.count, 2);
    assert.ok(o.costUsd > 0);
    assert.deepEqual(o.layers.map((l) => l.layer), ['channel', 'ai', 'tools', 'store']);
    assert.equal(o.layers.find((l) => l.layer === 'ai')?.calls, 4);
    assert.ok(o.cacheHitRate > 0.6 && o.cacheHitRate < 0.7);
  });

  test('traces: newest first, a page at a time, filtered by site and refused for unknown values', async () => {
    const all = await get<TracesResponse>('/traces');
    assert.deepEqual(all.items.map((s) => s.traceId), ['t2', 't1']);
    const page = await get<TracesResponse>('/traces', { limit: 1 });
    assert.equal(page.items.length, 1);
    const rest = await get<TracesResponse>('/traces', { limit: 1, cursor: page.nextCursor ?? '' });
    assert.deepEqual([...page.items, ...rest.items].map((s) => s.traceId), ['t2', 't1']);
    assert.deepEqual((await get<TracesResponse>('/traces', { site: 'cats.test' })).items.map((s) => s.traceId), ['t1']);
    assert.deepEqual((await get<TracesResponse>('/traces', { sort: 'agents', order: 'asc', groupBy: 'codeVersion' })).groups?.map((g) => [g.key, g.requests]), [['abc123', 2]]);
    assert.equal((await fetch(`${base}/traces?sort=nope`)).status, 400);
    assert.equal((await fetch(`${base}/traces?from=10&to=5`)).status, 400);
  });

  test('traces/:id and spans/:id: one request as a tree, a model call with its prompt and shared system prompt', async () => {
    const t = await get<TraceDetailResponse>('/traces/t1');
    assert.equal(t.summary.goal, 'find-cats');
    assert.equal(t.live, false);
    const kinds = new Set(t.spans.map((s) => s.kind));
    for (const kind of ['channel.in', 'task', 'turn', 'llm', 'tool', 'engine', 'channel.out'] as const) assert.ok(kinds.has(kind), `has ${kind}`);
    const llm = t.spans.find((s) => s.kind === 'llm');
    assert.ok(llm);
    const detail = await get<SpanDetailResponse>(`/spans/${llm.spanId}`);
    const input = detail.payload?.input as { system: unknown; messages: unknown[] };
    assert.match(String(input.system), /You are Browsy/);
    assert.ok(Array.isArray(input.messages));
    assert.equal((await fetch(`${base}/traces/nope`)).status, 404);
    assert.equal((await fetch(`${base}/spans/nope`)).status, 404);
  });

  test('models, tools, agents, channels, store and system', async () => {
    const m = await get<ModelsResponse>('/models');
    assert.deepEqual(m.rows.map((r) => [r.role, r.model, r.calls]), [['lead', 'claude-opus-5-5', 4]]);
    const tools = await get<ToolsResponse>('/tools');
    assert.deepEqual(tools.tools.map((t) => [t.name, t.role, t.calls, t.effects]), [['navigate', 'orchestrator', 2, { navigated: 2 }]]);
    assert.deepEqual(tools.sessions.byProvider, { fake: 2 });
    const agents = await get<AgentsResponse>('/agents');
    assert.deepEqual([agents.agents.count, agents.agents.byRole, agents.agents.byOutcome], [2, { orchestrator: 2 }, { done: 2 }]);
    const channels = await get<ChannelsResponse>('/channels');
    assert.deepEqual(channels.channels.map((c) => [c.channel, c.inbound, c.routing]), [['telegram', 2, { started_task: 2 }]]);
    const store = await get<StoreResponse>('/store');
    assert.ok(store.telemetry.spans > 10);
    const system = await get<SystemResponse>('/system');
    assert.deepEqual([system.codeVersion, system.monitor.mode, system.monitor.store, system.droppedSpans], ['abc123', 'on', 'custom', 0]);
  });

  test('export: one CSV row per trace with a fixed header, and NDJSON with one object per line', async () => {
    const csv = await fetch(`${base}/export?what=traces&format=csv`);
    assert.equal(csv.status, 200);
    const lines = (await csv.text()).trim().split('\r\n');
    assert.equal(lines.length, 3);
    assert.match(lines[0] ?? '', /^traceId,taskId,channel,goal,status/);
    const nd = await fetch(`${base}/export?what=spans&format=ndjson`);
    const objects = (await nd.text()).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.ok(objects.length > 10 && objects.every((o) => typeof o.spanId === 'string'));
  });

  test('the live feed sends the backlog, then each new span, as server-sent events', async () => {
    const abort = new AbortController();
    const res = await fetch(`${base}/live`, { signal: abort.signal });
    assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
    const reader = res.body!.getReader();
    const events: LiveEvent[] = [];
    let buffer = '';
    const readUntil = async (done: () => boolean) => {
      while (!done()) {
        const { value } = await reader.read();
        buffer += new TextDecoder().decode(value);
        const parts = buffer.split('\n\n');
        buffer = parts.pop() ?? '';
        for (const part of parts) {
          const data = part.split('\n').find((l) => l.startsWith('data: '));
          if (data) events.push(JSON.parse(data.slice(6)) as LiveEvent);
        }
      }
    };
    await readUntil(() => events.some((e) => e.type === 'trace'));
    await monitor.telemetry.trace({ traceId: 'live-1', name: 'live run' }, async () => undefined);
    await readUntil(() => events.some((e) => e.type === 'span' && e.span.traceId === 'live-1'));
    abort.abort();
    assert.ok(events.some((e) => e.type === 'span-start'));
    assert.ok(events.some((e) => e.type === 'agent' && e.role === 'orchestrator'));
  });

  test('only reads, and says so when monitoring is off', async () => {
    assert.equal((await fetch(`${base}/traces`, { method: 'POST' })).status, 405);
    assert.equal((await fetch(`${base}/nothing`)).status, 404);
    const off = await createMonitor({ env: { MONITOR: 'off' }, dataDir: dir });
    const choice = { endpoint: 'fake', model: 'm' };
    const offPanel = await startPanel({ store: openStore({ defaults: { lead: choice, judge: choice } }), control: { start() {}, deliver() {}, stop() {} }, router: { endpoints: () => [] }, port: 0, monitor: off.api });
    try {
      const res = await fetch(`${offPanel.url}/monitor/api/overview`);
      assert.equal(res.status, 503);
      assert.match(((await res.json()) as { error: string }).error, /MONITOR=off/);
    } finally {
      await offPanel.close();
    }
  });
});
