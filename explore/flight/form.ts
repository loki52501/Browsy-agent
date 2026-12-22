// What a recipe for Cleartrip's search form has to name: the pop-up's close control, the From and To
// boxes, the options typing a city opens (role, name, order), and what the page shows once both are set.
process.loadEnvFile('.env');
import { cdpSession } from '../../src/browser/session.ts';
const auth = { authorization: `Bearer ${process.env.NOTTE_API_KEY}`, 'content-type': 'application/json' };
const start = (await (await fetch('https://api.notte.cc/sessions/start', { method: 'POST', headers: auth, body: JSON.stringify({ idle_timeout_minutes: 3, max_duration_minutes: 6, proxies: false }) })).json()) as any;
try {
  const session = await cdpSession({ cdpUrl: start.cdp_url });
  const look = async () => (await session.observe()) as any;
  const show = (page: any, match: RegExp) => page.elements.filter((e: any) => match.test(e.name)).slice(0, 12).map((e: any) => `${e.ref} ${e.role}${e.type ? `/${e.type}` : ''} "${e.name}"${e.value ? ` = ${e.value}` : ''}`);
  await session.act({ tool: 'navigate', url: 'https://www.cleartrip.com/flights' });
  await session.act({ tool: 'wait', seconds: 6 });
  let page = await look();
  console.log('url', page.url, '| elements', page.elements.length);
  console.log('close-like:', show(page, /close|dismiss|not now|skip|later/i));
  console.log('form:', show(page, /where|search flights|from|to\b/i));
  const close = page.elements.find((e: any) => /^close/i.test(e.name));
  if (close) console.log('close click:', JSON.stringify(await session.act({ tool: 'click', ref: close.ref })).slice(0, 120));
  for (const [box, city] of [['Where from?', 'Bengaluru'], ['Where to?', 'New Delhi']] as const) {
    page = await look();
    const field = page.elements.find((e: any) => e.role === 'textbox' && e.name === box);
    console.log(`\n${box}:`, field ? `${field.ref} ${field.role}` : 'NOT FOUND');
    if (!field) continue;
    await session.act({ tool: 'click', ref: field.ref });
    await session.act({ tool: 'type', ref: field.ref, text: city });
    await session.act({ tool: 'wait', seconds: 2 });
    page = await look();
    const holding = page.elements.filter((e: any) => e.name.toLowerCase().includes(city.toLowerCase()));
    console.log(`elements holding "${city}" in page order:`, holding.slice(0, 8).map((e: any) => `${e.ref} ${e.role} "${e.name.slice(0, 70)}"`));
    const option = holding.find((e: any) => !['textbox', 'searchbox', 'combobox'].includes(e.role));
    if (option) await session.act({ tool: 'click', ref: option.ref });
    await session.act({ tool: 'wait', seconds: 1 });
    page = await look();
    console.log('after choosing, box reads:', show(page, /where (from|to)/i), '| text has city:', page.text.includes(city));
  }
  const at = page.text.indexOf('Bengaluru');
  console.log('\ntext around the form:', page.text.slice(Math.max(0, at - 200), at + 300).replace(/\s+/g, ' '));
  console.log('date button:', show(page, /^(mon|tue|wed|thu|fri|sat|sun),/i));
  await session.close().catch(() => undefined);
} finally {
  console.log('session stopped:', (await fetch(`https://api.notte.cc/sessions/${start.session_id}/stop`, { method: 'DELETE', headers: auth })).status);
}
