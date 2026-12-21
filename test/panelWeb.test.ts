// CATScan's screens on the panel: the web/ build served at /monitor, its routes answered with
// index.html, the read API under /monitor/api left alone, and a clear page when nothing is built.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startPanel } from '../src/panel/server.ts';
import { openStore } from '../src/store.ts';
import type { ModelChoice, Role } from '../src/contracts.ts';
import type { MonitorApi } from '../src/monitor/http/router.ts';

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
