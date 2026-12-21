// The login pop-up on Cleartrip: is its close control in what the agent sees, and does it cover the form?
process.loadEnvFile('.env');
import { cdpSession } from '../../src/browser/session.ts';
const auth = { authorization: `Bearer ${process.env.NOTTE_API_KEY}`, 'content-type': 'application/json' };
const start = (await (await fetch('https://api.notte.cc/sessions/start', { method: 'POST', headers: auth, body: JSON.stringify({ idle_timeout_minutes: 3, max_duration_minutes: 5, proxies: false }) })).json()) as any;
try {
  const session = await cdpSession({ cdpUrl: start.cdp_url });
  const js = async (code: string) => { const r = await session.act({ tool: 'run_js', code }); return r.ok ? r.output : JSON.stringify(r); };
  await session.act({ tool: 'navigate', url: 'https://www.cleartrip.com' });
  await session.act({ tool: 'wait', seconds: 6 });
  const page = await session.observe();
  console.log('elements the agent sees:', page.elements.length, '| first 12:', page.elements.slice(0, 12).map((e) => `${e.role}:${e.name || '(no name)'}`).join(' | '));
  console.log('unnamed elements in the list:', page.elements.filter((e) => !e.name).length);
  console.log('pop-up:', await js(`
    const vw=innerWidth, vh=innerHeight;
    const big=[...document.querySelectorAll('body *')].filter(el=>{const s=getComputedStyle(el); const r=el.getBoundingClientRect(); return (s.position==='fixed'||s.position==='absolute') && r.width>vw*0.25 && r.height>vh*0.25 && +s.zIndex>=10 && s.visibility!=='hidden' && s.display!=='none'});
    const modal=big.sort((a,b)=>(+getComputedStyle(b).zIndex)-(+getComputedStyle(a).zIndex))[0];
    if(!modal) return 'no overlay found';
    const clickable=[...modal.querySelectorAll('*')].filter(el=>{const s=getComputedStyle(el); const r=el.getBoundingClientRect(); return s.cursor==='pointer' && r.width>0 && r.width<60 && r.height<60});
    const closes=clickable.filter(el=>!el.querySelector('*') || el.querySelector('svg,path,img')).slice(0,5).map(el=>{const r=el.getBoundingClientRect(); return {tag:el.tagName, role:el.getAttribute('role'), aria:el.getAttribute('aria-label'), text:el.innerText?.slice(0,20)||'', hasSvg:!!el.querySelector('svg')||el.tagName==='svg', at:[Math.round(r.x+r.width/2),Math.round(r.y+r.height/2)], inAgentList: !!el.closest('[data-browsy-ref]')}});
    const from=[...document.querySelectorAll('input')].find(i=>/where from/i.test(i.placeholder||''));
    const fr=from&&from.getBoundingClientRect();
    const top=fr&&document.elementFromPoint(fr.x+fr.width/2, fr.y+fr.height/2);
    return {modalText: modal.innerText.replace(/\\s+/g,' ').slice(0,160), z:getComputedStyle(modal).zIndex, smallClickables: closes, fromBoxCoveredBy: top&&top!==from ? top.tagName+' '+String(top.className).slice(0,40) : 'not covered'};
  `));
  await session.close().catch(() => undefined);
} finally {
  console.log('session stopped:', (await fetch(`https://api.notte.cc/sessions/${start.session_id}/stop`, { method: 'DELETE', headers: auth })).status);
}
