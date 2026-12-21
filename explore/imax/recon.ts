// Can a Notte browser read tomorrow's showtimes at AMC Metreon (San Francisco's IMAX)? No model involved.
process.loadEnvFile('.env');
import { cdpSession } from '../../src/browser/session.ts';
const auth = { authorization: `Bearer ${process.env.NOTTE_API_KEY}`, 'content-type': 'application/json' };
const url = process.argv[2] ?? 'https://www.amctheatres.com/movie-theatres/san-francisco/amc-metreon-16/showtimes?date=2026-12-21';
const start = (await (await fetch('https://api.notte.cc/sessions/start', { method: 'POST', headers: auth, body: JSON.stringify({ idle_timeout_minutes: 3, max_duration_minutes: 5, proxies: process.argv[3] === 'proxy' }) })).json()) as any;
try {
  const session = await cdpSession({ cdpUrl: start.cdp_url });
  console.log('navigate:', JSON.stringify(await session.act({ tool: 'navigate', url })));
  await session.act({ tool: 'wait', seconds: 5 });
  const page = await session.observe();
  console.log('title:', page.title, '| url:', page.url.slice(0, 110), '| elements:', page.elements.length, '| text chars:', page.text.length);
  const r = await session.act({ tool: 'run_js', code: `
    const out=[];
    for (const a of document.querySelectorAll('a[href]')) {
      const t=(a.innerText||a.getAttribute('aria-label')||'').replace(/\\s+/g,' ').trim();
      if (/metreon|imax|theater-page/i.test(a.href+' '+t) && out.length<25) out.push(t.slice(0,60)+' -> '+a.href.slice(0,140));
    }
    const sections=[...document.querySelectorAll('section,li,article,div')].filter(el=>/dune: part three/i.test(el.innerText||'') && /imax/i.test(el.innerText||'') && (el.innerText||'').length<1500).slice(-1).map(el=>el.innerText.replace(/\\s+/g,' ').slice(0,900));
    return {links: out, duneImaxBlock: sections};` });
  console.log(r.ok ? r.output : JSON.stringify(r));
  await session.close().catch(() => undefined);
} finally {
  console.log('session stopped:', (await fetch(`https://api.notte.cc/sessions/${start.session_id}/stop`, { method: 'DELETE', headers: auth })).status);
}
