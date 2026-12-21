// Driving: does src/browser/notte.ts + cdpSession work against a real session? Per-action latency over CDP.
import { notteBrowser } from '../../src/browser/notte.ts';
import { cdpSession } from '../../src/browser/session.ts';
import { api, KEY, print, save } from './lib.ts';

const t = () => performance.now();
const report: any = {};

async function drive(label: string, open: () => Promise<any>) {
  const r: any = { label, steps: [] };
  const step = async (name: string, fn: () => Promise<any>) => {
    const t0 = t();
    try {
      const v = await fn();
      r.steps.push({ name, ms: Math.round(t() - t0), ok: true });
      return v;
    } catch (e: any) {
      r.steps.push({ name, ms: Math.round(t() - t0), ok: false, error: String(e?.message ?? e).slice(0, 300) });
      throw e;
    }
  };
  let session: any;
  try {
    session = await step('open (start + CDP attach)', open);
    const o1 = await step('observe blank', () => session.observe());
    r.blank = { url: o1.url, elements: o1.elements.length };
    r.nav = await step('navigate example.com', () => session.act({ tool: 'navigate', url: 'https://example.com' }));
    const o2 = await step('observe example.com', () => session.observe());
    r.observation = o2;
    r.observationChars = JSON.stringify(o2).length;
    const link = o2.elements.find((e: any) => e.role === 'link');
    r.click = await step('click link', () => session.act({ tool: 'click', ref: link.ref }));
    const o3 = await step('observe after click', () => session.observe());
    r.afterClick = { url: o3.url, title: o3.title };
    for (let i = 0; i < 5; i++) await step(`observe repeat ${i + 1}`, () => session.observe());
    for (let i = 0; i < 3; i++) await step(`run_js 1+1 #${i + 1}`, () => session.act({ tool: 'run_js', code: '1+1' }));
    r.js = await session.act({ tool: 'run_js', code: 'navigator.webdriver' });
  } catch (e: any) {
    r.error = String(e?.message ?? e).slice(0, 500);
  } finally {
    if (session) await step('close (CDP close + stop)', () => session.close()).catch(() => undefined);
  }
  return r;
}

// A. Our provider exactly as written (it sends idle 30 / max 120 and no proxies field, so proxies default to on).
const before = await api('GET', '/sessions?only_active=true');
report.ours = await drive('src/browser/notte.ts as written', () => notteBrowser({ apiKey: KEY }).open());

// B. Same CDP session code, but we start the session ourselves with proxies off, and time the gap to the first CDP reply.
let sessionId = '';
report.direct = await drive('cdpSession on a proxies:false session', async () => {
  const s = await api('POST', '/sessions/start', { proxies: false, idle_timeout_minutes: 2, max_duration_minutes: 5, tags: { probe: 'browsy-explore' } }, { log: '02-drive' });
  sessionId = s.body.session_id;
  report.direct_start_ms = s.ms;
  return cdpSession({ cdpUrl: s.body.cdp_url, onClose: async () => void (await api('DELETE', `/sessions/${sessionId}/stop`, undefined, { log: '02-drive' })) });
});
const st = await api('GET', `/sessions/${sessionId}`, undefined, { log: '02-drive' });
report.direct_status_after = { status: st.body?.status, close_reason: st.body?.close_reason, req: st.body?.network_request_bytes, res: st.body?.network_response_bytes };

// What did our provider's session look like? Find it in the list (most recent with idle 30).
const list = await api('GET', '/sessions?page_size=5', undefined, { log: '02-drive' });
report.recent = list.body?.items?.map((s: any) => ({ id: s.session_id, status: s.status, proxies: s.proxies, idle: s.idle_timeout_minutes, max: s.max_duration_minutes, close_reason: s.close_reason, req: s.network_request_bytes, res: s.network_response_bytes, duration: s.duration }));
report.activeBefore = before.body?.items?.length;
print('drive report', report);
save('02-drive.json', report);
