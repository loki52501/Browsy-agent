// Browser replay videos: saved when the replay is ready, with no signed link kept; served to the
// panel with range requests so the player can seek; deleted by retention; bad session ids refused.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { saveReplay } from '../src/browser/replay.ts';
import { deleteReplaysBefore, serveReplay } from '../src/monitor/replays.ts';

const SESSION = '257b6e3e-c4e5-41f1-a054-f9910c0d662c';

test('a replay is waited for, saved as <session>.mp4 with its start time, and its signed link is kept nowhere', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'browsy-replays-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const signed = ['https://bucket.test/v.mp4?X-Amz', 'Signature=abc123'].join('-');
  let asks = 0;
  const fake: typeof fetch = async (url) => {
    if (String(url).endsWith('/replay')) return ++asks < 2 ? new Response(JSON.stringify({ replay_status: 'processing' }), { status: 404 }) : new Response(JSON.stringify({ mp4_url: signed, video_start_ms: 1797931412068, video_duration_ms: 6920 }));
    if (String(url) === signed) return new Response(new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]));
    return new Response('', { status: 500 });
  };
  const meta = await saveReplay({ apiKey: 'k', sessionId: SESSION, dir, pollMs: 5, fetch: fake });
  assert.deepEqual([meta?.videoStartMs, meta?.videoDurationMs, meta?.bytes], [1797931412068, 6920, 8]);
  assert.equal(asks, 2, 'it waited for the replay to be ready');
  assert.ok(existsSync(join(dir, `${SESSION}.mp4`)));
  assert.doesNotMatch(readFileSync(join(dir, `${SESSION}.json`), 'utf8'), /bucket\.test|Signature/);
  await assert.rejects(saveReplay({ apiKey: 'k', sessionId: '../../etc', dir, fetch: fake }), /not a session id/);
});

test('the panel serves a replay whole or by range, and retention deletes old ones', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'browsy-replays-'));
  const fake: typeof fetch = async (url) => (String(url).endsWith('/replay') ? new Response(JSON.stringify({ mp4_url: 'https://b.test/v', video_start_ms: 1 })) : new Response(new Uint8Array(Array.from({ length: 100 }, (_, i) => i))));
  await saveReplay({ apiKey: 'k', sessionId: SESSION, dir, fetch: fake });
  const server = createServer((req, res) => serveReplay(dir, decodeURIComponent((req.url ?? '').slice(1)), req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });
  const whole = await fetch(`${base}/${SESSION}`);
  assert.deepEqual([whole.status, whole.headers.get('content-type'), (await whole.arrayBuffer()).byteLength], [200, 'video/mp4', 100]);
  const part = await fetch(`${base}/${SESSION}`, { headers: { range: 'bytes=10-19' } });
  assert.deepEqual([part.status, part.headers.get('content-range'), [...new Uint8Array(await part.arrayBuffer())]], [206, 'bytes 10-19/100', [10, 11, 12, 13, 14, 15, 16, 17, 18, 19]]);
  assert.equal((await fetch(`${base}/..%2F..%2Fetc%2Fpasswd`)).status, 400);
  assert.equal((await fetch(`${base}/00000000-0000-0000-0000-000000000000`)).status, 404);
  const old = (Date.now() - 40 * 86_400_000) / 1000;
  for (const ext of ['mp4', 'json']) utimesSync(join(dir, `${SESSION}.${ext}`), old, old);
  assert.equal(deleteReplaysBefore(dir, Date.now() - 30 * 86_400_000), 1);
  assert.equal(existsSync(join(dir, `${SESSION}.mp4`)), false);
});
