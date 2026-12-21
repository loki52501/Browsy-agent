// The agent pointer on a real Notte browser: glide, click, and screenshots taken through a second connection.
process.loadEnvFile('.env');
import { writeFileSync } from 'node:fs';
import { connectCdp } from '../../src/browser/cdp.ts';
import { cdpSession } from '../../src/browser/session.ts';
const auth = { authorization: `Bearer ${process.env.NOTTE_API_KEY}`, 'content-type': 'application/json' };
const start = (await (await fetch('https://api.notte.cc/sessions/start', { method: 'POST', headers: auth, body: JSON.stringify({ idle_timeout_minutes: 3, max_duration_minutes: 5, proxies: false }) })).json()) as any;
try {
  const session = await cdpSession({ cdpUrl: start.cdp_url, pointer: { label: 'Flight to Goa', color: '#7F77DD' } });
  const spy = await connectCdp(start.cdp_url);
  const target = ((await spy.send('Target.getTargets')) as any).targetInfos.find((t: any) => t.type === 'page');
  const { sessionId } = (await spy.send('Target.attachToTarget', { targetId: target.targetId, flatten: true })) as any;
  const shot = async (name: string) => {
    const { data } = (await spy.send('Page.captureScreenshot', { format: 'png' }, sessionId)) as any;
    writeFileSync(`explore/pointer/out/${name}.png`, Buffer.from(data, 'base64'));
  };
  const click = async (name: string, file: string) => {
    const page = await session.observe();
    const el = page.elements.find((e) => e.name === name);
    if (!el) throw new Error(`no element "${name}" on ${page.url}: ${page.elements.slice(0, 8).map((e) => e.name).join(' | ')}`);
    const started = Date.now();
    const done = session.act({ tool: 'click', ref: el.ref });
    await new Promise((r) => setTimeout(r, 170));
    await shot(file + '-moving');
    const result = await done;
    console.log(`click "${name}": ${JSON.stringify(result)} in ${Date.now() - started} ms`);
    await shot(file + '-arrived');
  };
  await session.act({ tool: 'navigate', url: 'https://the-internet.herokuapp.com/' });
  await session.act({ tool: 'run_js', code: "window.moves=0; document.addEventListener('mousemove',()=>window.moves++,true); return 1" });
  await click('Add/Remove Elements', '1-home');
  await click('Add Element', '2-add');
  await click('Add Element', '3-add-again');
  const page = await session.observe();
  console.log('ended on:', page.url, '| Delete buttons on page:', page.elements.filter((e) => e.name === 'Delete').length);
  console.log('pointer in what the agent sees:', /Flight to Goa/.test(page.text) || page.elements.some((e) => /Flight to Goa/.test(e.name)));
  await session.close().catch(() => undefined);
} finally {
  const stopped = await fetch(`https://api.notte.cc/sessions/${start.session_id}/stop`, { method: 'DELETE', headers: auth });
  console.log('session stopped:', stopped.status);
}
