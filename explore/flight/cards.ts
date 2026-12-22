// Does Cleartrip's results page build every flight card up front, or only the ones in view? Saves
// the live document (outerHTML) at load, then again after scrolling to the end, and counts the cards
// in each against the number of flights the page says it found.
process.loadEnvFile('.env');
import { writeFileSync, mkdirSync } from 'node:fs';
import { cdpSession } from '../../src/browser/session.ts';
import { waitForLiveIdle } from '../../src/live.ts';
// Exploration runs keep off Notte while the live service has a request in flight.
await waitForLiveIdle();
const auth = { authorization: `Bearer ${process.env.NOTTE_API_KEY}`, 'content-type': 'application/json' };
const start = (await (await fetch('https://api.notte.cc/sessions/start', { method: 'POST', headers: auth, body: JSON.stringify({ idle_timeout_minutes: 5, max_duration_minutes: 10, proxies: false }) })).json()) as any;
const URL_ = 'https://www.cleartrip.com/flights/results?adults=1&childs=0&infants=0&class=Economy&depart_date=14/01/2027&from=BLR&to=DEL&intl=n&origin=BLR%20-%20Bengaluru,%20IN&destination=DEL%20-%20New%20Delhi,%20IN&rnd_one=O&isCfw=false';
mkdirSync('explore/flight/out', { recursive: true });
try {
  const session = await cdpSession({ cdpUrl: start.cdp_url });
  const js = async (code: string) => { const r = await session.act({ tool: 'run_js', code }); return r.ok ? r.output : JSON.stringify(r); };
  await session.act({ tool: 'navigate', url: URL_ });
  await session.act({ tool: 'wait', seconds: 12 });
  const count = `const html = document.documentElement.outerHTML; const text = document.body.innerText;
    const said = (text.match(/(\\d+)\\s+(?:of\\s+(\\d+)\\s+)?flights?\\b/i) || [])[0] || 'none';
    const nums = new Set((text.match(/\\b(6E|AI|UK|SG|QP|IX|I5|G8)[- ]?\\d{2,4}\\b/g) || []).map(s => s.replace(/[- ]/, '-')));
    const prices = (text.match(/₹\\s?[\\d,]{4,}/g) || []).length;
    const books = [...document.querySelectorAll('button')].filter(b => b.innerText.trim() === 'Book').length;
    return JSON.stringify({ bytes: html.length, said, flightNumbers: nums.size, prices, bookButtons: books, scrollHeight: document.documentElement.scrollHeight });`;
  const at0 = await js(count);
  console.log('at load:', at0);
  writeFileSync('explore/flight/out/results-load.html', String(await js('return document.documentElement.outerHTML')));
  let last = 0;
  for (let n = 0; n < 40; n++) {
    const h = Number(await js('window.scrollTo(0, document.documentElement.scrollHeight); return document.documentElement.scrollHeight'));
    await session.act({ tool: 'wait', seconds: 1.5 });
    if (h === last) break;
    last = h;
  }
  console.log('after scrolling to the end:', await js(count));
  await session.close().catch(() => undefined);
} finally {
  console.log('session stopped:', (await fetch(`https://api.notte.cc/sessions/${start.session_id}/stop`, { method: 'DELETE', headers: auth })).status);
}
