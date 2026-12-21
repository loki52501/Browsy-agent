// Idle timeout with CDP-only activity and no REST calls in between, against a control session with no activity.
import { cdpSession } from '../../src/browser/session.ts';
import { api, print, save, sleep } from './lib.ts';

const log = '10-idle-pause';
const body = { proxies: false, idle_timeout_minutes: 1, max_duration_minutes: 4, tags: { probe: 'browsy-explore' } };
const a = await api('POST', '/sessions/start', body, { log });
const b = await api('POST', '/sessions/start', body, { log });
const out: any = { cdpDriven: a.body.session_id, control: b.body.session_id, cdpErrors: [] };
try {
  const session = await cdpSession({ cdpUrl: a.body.cdp_url });
  await session.act({ tool: 'navigate', url: 'https://example.com' });
  const t0 = Date.now();
  while (Date.now() - t0 < 85_000) {
    await sleep(10_000);
    try {
      await session.observe();
    } catch (e: any) {
      out.cdpErrors.push({ t: Math.round((Date.now() - t0) / 1000), e: String(e?.message ?? e).slice(0, 120) });
      break;
    }
  }
  await session.close().catch(() => undefined);
  for (const [k, id] of [['cdpDriven', a.body.session_id], ['control', b.body.session_id]]) {
    const r = await api('GET', `/sessions/${id}`, undefined, { log });
    out[`${k}Status`] = { status: r.body?.status, close_reason: r.body?.close_reason, last_accessed_at: r.body?.last_accessed_at, closed_at: r.body?.closed_at, created_at: r.body?.created_at };
  }
} finally {
  for (const id of [a.body.session_id, b.body.session_id]) await api('DELETE', `/sessions/${id}/stop`, undefined, { log });
  save('10b-idle-cdp-only.json', out);
  print('idle cdp-only', out);
}
