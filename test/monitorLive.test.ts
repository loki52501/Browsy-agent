// A request shows in CATScan while it runs: its root and running spans are written as start records,
// the API lists it as running and gives its open spans timed to now, and a viewer over the folder
// (web/scripts/panel.ts) sees the same while another process writes. Spans a dead process left open
// are closed when the next monitor starts. Span records are scrubbed like payloads.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TraceDetailResponse, TracesResponse } from '../src/monitor/api.ts';
import { createMonitorApi } from '../src/monitor/http/router.ts';
import { createMonitor, type Monitor } from '../src/monitor/index.ts';
import { LiveHub } from '../src/monitor/liveHub.ts';
import { createFileTelemetry, followFileTelemetry } from '../src/monitor/store/file.ts';
import type { TelemetryStore } from '../src/monitor/store/TelemetryStore.ts';
import { startPanel } from '../src/panel/server.ts';
import { openStore } from '../src/store.ts';

const none = { endpoint: 'none', model: 'none' };
async function panelOver(source: TelemetryStore | Monitor) {
  const api = 'api' in source ? source.api : createMonitorApi({ store: source, hub: new LiveHub(), codeVersion: 't', startedAt: Date.now(), monitor: { mode: 'on', payloads: 'full', payloadDays: 0, spanDays: 0, store: 'file' }, models: () => ({}), recorder: () => ({ queued: 0, dropped: 0 }) });
  const panel = await startPanel({ store: openStore({ defaults: { lead: none, judge: none } }), control: { start() {}, deliver() {}, stop() {} }, router: { endpoints: () => [] }, port: 0, monitor: api });
  const get = async <T>(path: string): Promise<T> => (await fetch(`${panel.url}/monitor/api${path}`)).json() as Promise<T>;
  return { panel, get };
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('a running request is listed and its open spans shown, in the service and in a viewer of its folder, then finished', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'browsy-live-monitor-'));
  const monitor = await createMonitor({ env: { MONITOR: 'on' }, dataDir });
  const service = await panelOver(monitor);
  const viewer = await panelOver(followFileTelemetry(join(dataDir, 'monitor'), { everyMs: 0 }));
  t.after(async () => {
    await Promise.all([service.panel.close(), viewer.panel.close(), monitor.stop()]);
    rmSync(dataDir, { recursive: true, force: true });
  });

  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const run = monitor.telemetry.trace({ traceId: 'live-1', name: 'Find kettles', agent: 'Find kettles' }, async () => {
    await monitor.telemetry.span({ kind: 'tool', name: 'navigate', attrs: { label: 'navigate https://shop.test/' } }, async () => sleep(5));
    await monitor.telemetry.span({ kind: 'llm', name: 'loop' }, () => gate);
  });
  await sleep(1200);
  for (const [who, side] of [['service', service], ['viewer', viewer]] as const) {
    const list = await side.get<TracesResponse>('/traces');
    assert.deepEqual(list.items.map((s) => [s.traceId, s.status]), [['live-1', 'running']], `${who}: the running request is listed`);
    const detail = await side.get<TraceDetailResponse>('/traces/live-1');
    assert.equal(detail.live, true, who);
    const byName = new Map(detail.spans.map((s) => [s.name, s]));
    assert.equal(byName.get('navigate')?.status, 'ok', `${who}: the finished step`);
    assert.equal(byName.get('loop')?.attrs.open, true, `${who}: the model call still running`);
    assert.ok((byName.get('loop')?.durationMs ?? 0) >= 1000, `${who}: timed to now`);
  }
  release();
  await run;
  await monitor.flush();
  await sleep(1200);
  for (const side of [service, viewer]) {
    const list = await side.get<TracesResponse>('/traces');
    assert.deepEqual(list.items.map((s) => s.traceId), ['live-1']);
    assert.notEqual(list.items[0]?.status, 'running');
    const detail = await side.get<TraceDetailResponse>('/traces/live-1');
    assert.equal(detail.spans.some((s) => s.attrs.open === true), false);
  }
});

test('spans a dead process left open are closed as cancelled when the next monitor starts', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'browsy-stale-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const crashed = createFileTelemetry(join(dataDir, 'monitor'));
  const start = { spanId: 's1', traceId: 't1', parentSpanId: null, kind: 'task' as const, layer: 'runner' as const, name: 'Find kettles', agent: 'a', phase: 'answer' as const, status: 'unknown' as const, error: null, startedAt: Date.now() - 1000, durationMs: 0, selfMs: 0, model: null, providerId: null, tokens: null, costUsd: null, site: null, attrs: {}, hasPayload: false };
  await crashed.write({ spans: [], payloads: [], metrics: [], opened: [start] });
  assert.equal((await crashed.openSpans()).length, 1);
  const monitor = await createMonitor({ env: { MONITOR: 'on' }, dataDir });
  t.after(() => monitor.stop());
  assert.equal((await monitor.store!.openSpans()).length, 0);
  assert.equal((await monitor.store!.getSpan('s1'))?.status, 'cancelled');
});

test('span records are scrubbed before they are stored: no Notte link, share token or secret field', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'browsy-scrub-span-'));
  const monitor = await createMonitor({ env: { MONITOR: 'on' }, dataDir });
  t.after(async () => {
    await monitor.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const link = ['https://', 'console.', 'notte', '.cc/static/viewer?ws=x&jwt=y'].join('');
  const share = ['nshare', 'abcdef123456'].join('_');
  await monitor.telemetry.trace({ traceId: 'scrub-1', name: `open ${link}`, agent: 'a' }, async () => {
    await monitor.telemetry.span({ kind: 'engine', name: 'open', attrs: { viewer: link, token: 'not-to-be-kept', note: `share ${share}` } }, async () => undefined);
  });
  await monitor.flush();
  const stored = JSON.stringify(await monitor.store!.listSpans('scrub-1'));
  assert.ok(!stored.includes('notte.cc') && !stored.includes(share) && !stored.includes('not-to-be-kept'), stored);
});
