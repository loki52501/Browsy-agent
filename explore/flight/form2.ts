// Second look at Cleartrip's From and To lists: what find returns for the typed city, in what order,
// and what the boxes and page show after its first non-field result is clicked.
process.loadEnvFile('.env');
import { cdpSession } from '../../src/browser/session.ts';
const auth = { authorization: `Bearer ${process.env.NOTTE_API_KEY}`, 'content-type': 'application/json' };
const start = (await (await fetch('https://api.notte.cc/sessions/start', { method: 'POST', headers: auth, body: JSON.stringify({ idle_timeout_minutes: 3, max_duration_minutes: 6, proxies: false }) })).json()) as any;
try {
  const session = await cdpSession({ cdpUrl: start.cdp_url });
  const look = async () => (await session.observe()) as any;
  await session.act({ tool: 'navigate', url: 'https://www.cleartrip.com/flights' });
  await session.act({ tool: 'wait', seconds: 6 });
  let page = await look();
  const close = page.elements.find((e: any) => /^close/i.test(e.name));
  if (close) await session.act({ tool: 'click', ref: close.ref });
  for (const [box, city] of [['Where from?', 'Bengaluru'], ['Where to?', 'New Delhi']] as const) {
    page = await look();
    const field = page.elements.find((e: any) => e.role === 'textbox' && e.name === box);
    await session.act({ tool: 'click', ref: field.ref });
    await session.act({ tool: 'type', ref: field.ref, text: city });
    await session.act({ tool: 'wait', seconds: 2 });
    const found = ((await session.act({ tool: 'find', query: city } as any)) as any).data;
    const rows = (found?.found ?? []) as any[];
    console.log(`\nfind "${city}": ${found?.total} results`, rows.slice(0, 6).map((f) => `${f.ref} ${f.role} "${String(f.name).slice(0, 60)}" (${f.x},${f.y})`));
    const pick = rows.find((f) => !['textbox', 'searchbox', 'combobox'].includes(f.role));
    if (pick) console.log('click', pick.ref, JSON.stringify(await session.act({ tool: 'click', ref: pick.ref })).slice(0, 80));
    await session.act({ tool: 'wait', seconds: 1 });
    page = await look();
    console.log('boxes:', page.elements.filter((e: any) => /^where (from|to)/i.test(e.name)).map((e: any) => `${e.name} = ${e.value ?? ''}`));
  }
  const i = page.text.search(/One way/);
  console.log('\ntext after both:', page.text.slice(i, i + 260).replace(/\s+/g, ' '));
  await session.close().catch(() => undefined);
} finally {
  console.log('session stopped:', (await fetch(`https://api.notte.cc/sessions/${start.session_id}/stop`, { method: 'DELETE', headers: auth })).status);
}
