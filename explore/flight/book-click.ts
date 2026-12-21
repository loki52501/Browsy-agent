// Why did "Book" do nothing? Click it once and look at the browser's tab list before and after.
process.loadEnvFile('.env');
import { connectCdp } from '../../src/browser/cdp.ts';
import { cdpSession } from '../../src/browser/session.ts';
const key = process.env.NOTTE_API_KEY!;
const auth = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
const start = (await (await fetch('https://api.notte.cc/sessions/start', { method: 'POST', headers: auth, body: JSON.stringify({ idle_timeout_minutes: 5, max_duration_minutes: 10, proxies: process.argv[2] === 'proxy' }) })).json()) as any;
const stop = () => fetch(`https://api.notte.cc/sessions/${start.session_id}/stop`, { method: 'DELETE', headers: auth });
try {
  const session = await cdpSession({ cdpUrl: start.cdp_url });
  const spy = await connectCdp(start.cdp_url);
  const tabs = async () => ((await spy.send('Target.getTargets')) as any).targetInfos.filter((t: any) => t.type === 'page').map((t: any) => `${t.url.slice(0, 80)}${t.openerId ? ' (opened by another tab)' : ''}`);
  await session.act({ tool: 'navigate', url: 'https://www.cleartrip.com/flights' });
  await session.act({ tool: 'wait', seconds: 4 });
  await session.act({ tool: 'navigate', url: 'https://www.cleartrip.com/flights/results?adults=1&childs=0&infants=0&class=Economy&depart_date=10/01/2027&from=DEL&to=GOI&intl=n&origin=DEL%20-%20New%20Delhi,%20IN&destination=GOI%20-%20Goa,%20IN&sd=1797830039700&rnd_one=O&isCfw=false' });
  await session.act({ tool: 'wait', seconds: 10 });
  let page = await session.observe();
  console.log('results page:', page.title, '| elements', page.elements.length, '| tabs', page.tabCount);
  console.log('page text start:', page.text.replace(/\s+/g, ' ').slice(0, 300));
  const js = async (code: string) => { const r = await session.act({ tool: 'run_js', code }); return r.ok ? r.output : JSON.stringify(r); };
  console.log('Book buttons on the page:', await js(`const bs=[...document.querySelectorAll('button')].filter(b=>b.innerText.trim()==='Book'); const b=bs[0]; const r=b?b.getBoundingClientRect():null; return {count:bs.length, inView:r?{x:r.x,y:r.y,w:r.width,h:r.height}:null, disabled:b?b.disabled:null, top:r?document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.outerHTML.slice(0,120):null, ua:navigator.userAgent, webdriver:navigator.webdriver, popups:typeof window.open}`));
  console.log('in our element list:', page.elements.filter((e) => /book/i.test(e.name)).slice(0, 3));
  await js(`window.__opened=[]; const o=window.open; window.open=function(...a){window.__opened.push(String(a[0])); return o.apply(this,a)}; window.__errs=[]; window.__clicks=[]; document.addEventListener('click',e=>window.__clicks.push((e.isTrusted?'trusted ':'synthetic ')+e.target.outerHTML.slice(0,80)),true); window.addEventListener('error',e=>window.__errs.push(e.message)); window.addEventListener('unhandledrejection',e=>window.__errs.push('rej '+(e.reason&&e.reason.message||e.reason))); return 1`);
  console.log('tabs before:', await tabs());
  console.log('scroll+real click:', await js(`const b=[...document.querySelectorAll('button')].filter(b=>b.innerText.trim()==='Book')[0]; b.scrollIntoView({block:'center'}); b.setAttribute('data-probe','1'); return 'ok'`));
  page = await session.observe();
  const book = page.elements.find((e) => /^book$/i.test(e.name.trim()));
  console.log('Book in list after scrolling to it:', JSON.stringify(book));
  if (book) console.log('click:', JSON.stringify(await session.act({ tool: 'click', ref: book.ref })));
  await session.act({ tool: 'wait', seconds: 5 });
  console.log('after real click:', await js(`return {url:location.href.slice(0,70), opened:window.__opened, clicksSeen:window.__clicks, net:performance.getEntriesByType('resource').slice(-6).map(e=>e.name.slice(0,90))}`));
  console.log('fare strip:', await js(`const s=document.querySelector('[class*=FareHorizontalScrollStrip]'); return s?{text:s.innerText.replace(/\\s+/g,' ').slice(0,500), buttons:[...s.querySelectorAll('button')].map(b=>b.innerText.trim()).slice(0,8)}:'none'`));
  page = await session.observe();
  const names = page.elements.map((e) => e.name.trim());
  console.log('our reader: elements', page.elements.length, '| text chars', page.text.length, '| buttons named like the strip:', names.filter((n) => /book now|continue|select|fare/i.test(n)).slice(0, 6));
  await session.close().catch(() => undefined);
} finally {
  await stop();
  console.log('session stopped');
}
