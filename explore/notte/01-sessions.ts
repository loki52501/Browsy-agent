// Sessions: start/status/stop shapes and latency, defaults, option validation.
import { api, print, shape, save } from './lib.ts';

const started: string[] = [];
const results: any[] = [];

async function start(label: string, body: unknown) {
  const r = await api('POST', '/sessions/start', body, { log: '01-sessions' });
  print(`start ${label} -> ${r.status} in ${r.ms}ms`, r.body ?? r.text.slice(0, 500));
  if (r.body?.session_id) started.push(r.body.session_id);
  results.push({ label, status: r.status, ms: r.ms });
  return r;
}

try {
  // 1. Defaults, nothing in the body.
  const a = await start('defaults {}', {});
  save('01-start-defaults.json', a.body);
  print('start response shape', shape(a.body));
  const id = a.body.session_id;

  const st = await api('GET', `/sessions/${id}`, undefined, { log: '01-sessions' });
  print(`status ${st.ms}ms`, st.body);
  save('01-status-active.json', st.body);
  const dbg = await api('GET', `/sessions/${id}/debug`, undefined, { log: '01-sessions' });
  print(`debug ${dbg.status} ${dbg.ms}ms`, dbg.body ?? dbg.text.slice(0, 300));
  const list = await api('GET', '/sessions', undefined, { log: '01-sessions' });
  print('list while running', { count: list.body?.items?.length, first: list.body?.items?.[0] && shape(list.body.items[0]) });

  const stop = await api('DELETE', `/sessions/${id}/stop`, undefined, { log: '01-sessions' });
  print(`stop ${stop.status} ${stop.ms}ms`, stop.body ?? stop.text);
  save('01-stop.json', stop.body);
  results.push({ label: 'stop defaults', status: stop.status, ms: stop.ms });
  const after = await api('GET', `/sessions/${id}`, undefined, { log: '01-sessions' });
  print('status after stop', after.body);
  save('01-status-closed.json', after.body);
  const again = await api('DELETE', `/sessions/${id}/stop`, undefined, { log: '01-sessions' });
  print(`second stop ${again.status}`, again.body ?? again.text.slice(0, 300));

  // 2. Three timed starts with proxies off and explicit options.
  for (let i = 0; i < 3; i++) {
    const r = await start(`no-proxy #${i + 1}`, {
      proxies: false,
      idle_timeout_minutes: 2,
      max_duration_minutes: 5,
      viewport_width: 1280,
      viewport_height: 800,
      solve_captchas: false,
      tags: { probe: 'browsy-explore' },
    });
    if (i === 0) save('01-start-options.json', r.body);
    const s = await api('DELETE', `/sessions/${r.body.session_id}/stop`, undefined, { log: '01-sessions' });
    results.push({ label: `stop no-proxy #${i + 1}`, status: s.status, ms: s.ms });
  }

  // 3. Validation edges (each either 422s or starts a session that we stop at once).
  await start('idle 31 (over API max 30)', { proxies: false, idle_timeout_minutes: 31 });
  await start('max 1440', { proxies: false, max_duration_minutes: 1440, idle_timeout_minutes: 1 });
  await start('headless field (not in schema)', { proxies: false, headless: true, max_duration_minutes: 2 });
  await start('viewport too small', { proxies: false, viewport_width: 100, viewport_height: 100 });
} finally {
  for (const id of started) {
    const s = await api('DELETE', `/sessions/${id}/stop`, undefined, { log: '01-sessions' });
    console.log('cleanup stop', id, s.status);
  }
  print('timings', results);
  save('01-timings.json', results);
}
