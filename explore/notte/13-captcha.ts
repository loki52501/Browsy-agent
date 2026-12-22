// 13. Captcha on a real session: does GET /sessions/{id} give a fresh viewer link (and for how long),
// and what does page/execute captcha_solve answer on Google's reCAPTCHA demo, and how long does it take?
// Prints no link or token: only whether one is there, its JWT capability and lifetime.
process.loadEnvFile('.env');
import { cdpSession } from '../../src/browser/session.ts';
const key = process.env.NOTTE_API_KEY ?? '';
const auth = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
const api = 'https://api.notte.cc';
const start = (await (await fetch(`${api}/sessions/start`, { method: 'POST', headers: auth, body: JSON.stringify({ idle_timeout_minutes: 5, max_duration_minutes: 10, proxies: false, solve_captchas: true }) })).json()) as any;
const sid = start.session_id as string;
const jwtOf = (url: string) => { const m = /jwt=([\w-]+\.([\w-]+)\.[\w-]+)/.exec(url); if (!m) return null; try { const c = JSON.parse(Buffer.from(m[2]!, 'base64url').toString()); return { cap: c.cap, life_s: c.exp - c.iat }; } catch { return null; } };
try {
  console.log('start: solve_captchas', start.solve_captchas, '| viewer_url there:', typeof start.viewer_url === 'string', jwtOf(start.viewer_url ?? ''));
  const got = (await (await fetch(`${api}/sessions/${sid}`, { headers: auth })).json()) as any;
  console.log('GET session: viewer_url there:', typeof got.viewer_url === 'string', jwtOf(got.viewer_url ?? ''), '| same as start:', got.viewer_url === start.viewer_url, '| keys', Object.keys(got).filter((k) => /view|url|debug/i.test(k)));
  const session = await cdpSession({ cdpUrl: start.cdp_url });
  await session.act({ tool: 'navigate', url: 'https://www.google.com/recaptcha/api2/demo' });
  await session.act({ tool: 'wait', seconds: 3 });
  const t0 = Date.now();
  const res = await fetch(`${api}/sessions/${sid}/page/execute`, { method: 'POST', headers: auth, body: JSON.stringify({ type: 'captcha_solve', captcha_type: 'recaptcha' }) });
  const body = (await res.json().catch(() => null)) as any;
  console.log(`captcha_solve: HTTP ${res.status} in ${((Date.now() - t0) / 1000).toFixed(1)} s`, JSON.stringify(body && { success: body.success, message: String(body.message ?? '').slice(0, 200), code: body.code, action_executed: body.action_executed, captcha: body.captcha, exception: body.exception && String(body.exception).slice(0, 200) }));
  const token = await session.act({ tool: 'run_js', code: "return document.querySelector('#g-recaptcha-response')?.value?.length ?? -1" });
  console.log('g-recaptcha-response length after:', token.ok ? token.output : JSON.stringify(token));
  await session.close().catch(() => undefined);
} finally {
  console.log('stop:', (await fetch(`${api}/sessions/${sid}/stop`, { method: 'DELETE', headers: auth })).status);
}
