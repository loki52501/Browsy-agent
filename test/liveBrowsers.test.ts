// The live view of an open browser: a screencast shared by its viewers, the newest picture first for
// a new one, stopped when the last leaves, ended when the browser closes; served as server-sent events.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { findChrome, localChrome } from '../src/browser/local.ts';
import type { ScreenFrame } from '../src/contracts.ts';
import { createMonitorApi } from '../src/monitor/http/router.ts';
import { LiveBrowsers } from '../src/monitor/liveBrowsers.ts';
import { LiveHub } from '../src/monitor/liveHub.ts';
import { createMemoryTelemetry } from '../src/monitor/store/memory.ts';

const skip = findChrome() ? false : 'Chrome not found';
const PAGE = '<!doctype html><body><h1 id=n>0</h1><script>let i=0;setInterval(()=>document.getElementById("n").textContent=++i,100)</script></body>';
const until = async (check: () => boolean, ms = 10_000) => {
  for (const end = Date.now() + ms; !check(); ) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
};

test('a live browser streams pictures to its viewers, shares one screencast, and ends when it closes', { skip, timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'browsy-live-view-'));
  const browser = await localChrome({ tempDir: dir }).open();
  t.after(async () => {
    await browser.close().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  });
  // A page that changes ten times a second, so the screencast has pictures to send.
  const site = createServer((_req, res) => void res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE));
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => site.close(resolve)));
  await browser.act({ tool: 'navigate', url: `http://127.0.0.1:${(site.address() as AddressInfo).port}/` });
  const live = new LiveBrowsers();
  live.add('sess-local-1', browser);
  const a: ScreenFrame[] = [];
  const b: ScreenFrame[] = [];
  let ended = 0;
  const stopA = live.watch('sess-local-1', (f) => a.push(f), () => ended++)!;
  await until(() => a.length >= 2);
  assert.match(a[0]!.jpeg, /^\/9j\//, 'a JPEG');
  const stopB = live.watch('sess-local-1', (f) => b.push(f), () => ended++)!;
  assert.ok(b.length >= 1, 'a new viewer gets the newest picture at once');
  stopA();
  stopB();
  const seen = a.length;
  await new Promise((r) => setTimeout(r, 600));
  assert.ok(a.length === seen, 'no picture after the viewer left');
  assert.equal(live.watch('nope', () => undefined, () => undefined), null);

  // Over HTTP: frames, then "closed" when the browser closes.
  const api = createMonitorApi({ store: createMemoryTelemetry(), hub: new LiveHub(), codeVersion: 't', startedAt: 0, monitor: { mode: 'on', payloads: 'full', payloadDays: 0, spanDays: 0, store: 'file' }, models: () => ({}), recorder: () => ({ queued: 0, dropped: 0 }), liveBrowsers: live });
  const server = createServer((req, res) => void api(req, res, (req.url ?? '').replace('/monitor/api', ''), new URLSearchParams()));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/monitor/api/browsers/sess-local-1/live`);
  const reader = res.body!.getReader();
  let text = '';
  const read = async (want: RegExp) => {
    while (!want.test(text)) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
  };
  await read(/"type":"frame"/);
  live.remove('sess-local-1');
  await read(/"type":"closed"/);
  assert.match(text, /"type":"closed"/);
  assert.equal(ended, 0, 'the viewers that had left were not told again');
});
