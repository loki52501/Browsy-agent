// 12. What video_start_ms is: a session opens a page, waits, opens another; we note our clock at
// each step, stop the session, save the replay with saveReplay, and print the meta against our times.
process.loadEnvFile('.env');
import { saveReplay } from '../../src/browser/replay.ts';
import { cdpSession } from '../../src/browser/session.ts';
const key = process.env.NOTTE_API_KEY ?? '';
const auth = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
const t0 = Date.now();
const start = (await (await fetch('https://api.notte.cc/sessions/start', { method: 'POST', headers: auth, body: JSON.stringify({ idle_timeout_minutes: 3, max_duration_minutes: 5, proxies: false }) })).json()) as any;
const started = Date.now();
const marks: Array<[string, number]> = [];
const session = await cdpSession({ cdpUrl: start.cdp_url });
await session.act({ tool: 'navigate', url: 'https://example.com/' });
marks.push(['example.com loaded', Date.now()]);
await session.act({ tool: 'wait', seconds: 3 });
await session.act({ tool: 'navigate', url: 'https://www.iana.org/help/example-domains' });
marks.push(['iana loaded', Date.now()]);
await session.act({ tool: 'wait', seconds: 2 });
await session.close().catch(() => undefined);
const stop = await fetch(`https://api.notte.cc/sessions/${start.session_id}/stop?wait=true`, { method: 'DELETE', headers: auth });
const stopped = Date.now();
console.log('stop', stop.status, '| start call', started - t0, 'ms');
const meta = await saveReplay({ apiKey: key, sessionId: start.session_id, dir: '/tmp/claude-1000/s/426962601080/scratchpad/replays' });
const ready = Date.now();
console.log('replay ready after', Math.round((ready - stopped) / 1000), 's', meta ? `bytes ${meta.bytes}` : 'NONE');
if (meta) {
  console.log('video_start_ms', meta.videoStartMs, '| video_duration_ms', meta.videoDurationMs);
  console.log('our session start (epoch ms)', started, '| stop', stopped, '| our span', stopped - started, 'ms');
  if (meta.videoStartMs && meta.videoStartMs > 1e12) {
    console.log('video starts', meta.videoStartMs - started, 'ms after our start call returned');
    for (const [what, at] of marks) console.log(`  ${what}: video time ${((at - meta.videoStartMs) / 1000).toFixed(1)} s`);
  }
}
