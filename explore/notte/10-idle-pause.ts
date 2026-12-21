// Does CDP-only activity keep a session alive past idle_timeout_minutes=1? Then pause/resume behavior.
import { cdpSession } from '../../src/browser/session.ts';
import { api, print, save, sleep } from './lib.ts';

const log = '10-idle-pause';
const out: any = { polls: [] };
const s = await api('POST', '/sessions/start', { proxies: false, idle_timeout_minutes: 1, max_duration_minutes: 4, tags: { probe: 'browsy-explore' } }, { log });
const id = s.body.session_id;
out.session = id;
const status = async () => {
  const r = await api('GET', `/sessions/${id}`, undefined, { log });
  return { status: r.body?.status, close_reason: r.body?.close_reason, last_accessed_at: r.body?.last_accessed_at?.slice(11, 23), pausable: r.body?.pausable };
};
try {
  const session = await cdpSession({ cdpUrl: s.body.cdp_url });
  await session.act({ tool: 'navigate', url: 'https://example.com' });
  const t0 = Date.now();
  // 100 s of CDP-only work (an observe every 10 s); poll status without touching the page API.
  for (let i = 0; i < 10; i++) {
    await sleep(10_000);
    let ok = true;
    try {
      await session.observe();
    } catch (e: any) {
      ok = false;
      out.cdpError = String(e?.message ?? e).slice(0, 200);
    }
    out.polls.push({ t: Math.round((Date.now() - t0) / 1000), cdpOk: ok, ...(await status()) });
    if (!ok) break;
  }
  await session.close();

  if (out.polls.at(-1)?.status === 'active') {
    const p = await api('POST', `/sessions/${id}/pause`, undefined, { log });
    out.pause = { status: p.status, ms: p.ms, body: p.status === 200 ? { status: p.body?.status, cdp_url: p.body?.cdp_url ? 'present' : null, viewer_url: p.body?.viewer_url ? 'present' : null } : p.body ?? p.text.slice(0, 300) };
    out.afterPause = await status();
    if (p.status === 200) {
      await sleep(5000);
      const r = await api('POST', `/sessions/${id}/resume`, undefined, { log });
      out.resume = { status: r.status, ms: r.ms, body: r.status === 200 ? { status: r.body?.status, cdpChanged: r.body?.cdp_url !== s.body.cdp_url } : r.body ?? r.text.slice(0, 300) };
      const u = await api('POST', `/sessions/${id}/page/execute`, { type: 'evaluate_js', code: 'location.href' }, { log });
      out.pageAfterResume = u.body?.data?.markdown ?? u.body;
    }
  }
} catch (e: any) {
  out.error = String(e?.stack ?? e).slice(0, 500);
} finally {
  const st = await api('DELETE', `/sessions/${id}/stop`, undefined, { log });
  out.stop = { status: st.status, close_reason: st.body?.close_reason };
  save('10-idle-pause.json', out);
  print('idle/pause', out);
}
