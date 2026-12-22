// Piece 2 on the real thing: Cleartrip's results on Notte, save_page to the user's smol computer,
// and one BeautifulSoup script that returns the flights leaving 06:00 to 12:00 as rows.
process.loadEnvFile('.env');
import { writeFileSync } from 'node:fs';
import { notteBrowser } from '../../src/browser/notte.ts';
import { createComputers, type Owner } from '../../src/computer/computers.ts';
import { sharedLease } from '../../src/computer/fileLease.ts';
import type { SessionId, ToolContext } from '../../src/contracts.ts';
import { smolClient } from '../../src/jobs/smol.ts';
import { computerTools } from '../../src/tools/computer.ts';
import { waitForLiveIdle } from '../../src/live.ts';
// Exploration runs keep off Notte while the live service has a request in flight.
await waitForLiveIdle();

const URL_ = 'https://www.cleartrip.com/flights/results?adults=1&childs=0&infants=0&class=Economy&depart_date=14/01/2027&from=BLR&to=DEL&intl=n&origin=BLR%20-%20Bengaluru,%20IN&destination=DEL%20-%20New%20Delhi,%20IN&rnd_one=O&isCfw=false';
export const SCRIPT = String.raw`import json, re
from bs4 import BeautifulSoup
soup = BeautifulSoup(open("pages/results.html").read(), "lxml")
said = re.search(r"(\d+)\s*of\s*(\d+)\s*flights", soup.get_text(" "))
rows = []
for book in soup.find_all("button", string=re.compile(r"^\s*Book\s*$")):
    card = book
    for _ in range(12):
        card = card.parent
        text = card.get_text(" ", strip=True)
        if re.search(r"\d{2}:\d{2}.*\d{2}:\d{2}", text) and "₹" in text:
            break
    times = re.findall(r"\b(\d{2}:\d{2})\b", text)
    price = re.search(r"₹\s?([\d,]+)", text)
    number = re.search(r"\b([A-Z0-9]{2})[- ]?(\d{2,4})\b", text)
    airline = re.match(r"([A-Za-z][A-Za-z .]+?)\s+[A-Z0-9]{2}[- ]?\d", text)
    rows.append({"airline": airline.group(1) if airline else None, "flight": f"{number.group(1)}-{number.group(2)}" if number else None,
                 "departs": times[0] if times else None, "arrives": times[1] if len(times) > 1 else None,
                 "price": int(price.group(1).replace(",", "")) if price else None})
window = [r for r in rows if r["departs"] and "06:00" <= r["departs"] <= "12:00"]
window.sort(key=lambda r: r["price"] or 10**9)
print(json.dumps({"said": said.group(0) if said else None, "cards": len(rows), "in_window": len(window), "cheapest": window[:5]}))`;

const owner: Owner = { kind: 'user', user: 'probe-cleartrip' };
const smol = smolClient({ apiKey: process.env.SMOLMACHINES_API_KEY ?? '' });
const computers = createComputers({ smol, lease: sharedLease(), image: { type: 'smolmachine', reference: process.env.BROWSY_COMPUTER_IMAGE ?? '' } });
const request = computers.forRequest(owner);
const browser = await notteBrowser({ apiKey: process.env.NOTTE_API_KEY ?? '', proxies: false }).open();
let machineId = '';
try {
  const [save, run] = computerTools();
  const ctx: ToolContext = { session: 'probe-1' as SessionId, path: '/w', level: 'worker', signal: new AbortController().signal, browser, computer: request.access };
  await browser.act({ tool: 'navigate', url: URL_ });
  for (let n = 0; n < 30 && !/of \d+ flights/.test((await browser.observe()).text); n++) await browser.act({ tool: 'wait', seconds: 1 });
  console.log('results shown:', /of \d+ flights/.exec((await browser.observe()).text)?.[0] ?? 'NO', '|', (await browser.observe()).url.slice(0, 60));
  let t = Date.now();
  const saved = await save!.run({ name: 'results' }, ctx);
  console.log(`save_page ${((Date.now() - t) / 1000).toFixed(1)} s:`, saved.kind === 'ok' ? saved.output.split('\n')[0] : JSON.stringify(saved));
  machineId = (await request.access.get()) && (await smol.list(`browsy-owner=${(await import('../../src/computer/computers.ts')).ownerKey(owner)}`))[0]?.id || '';
  t = Date.now();
  const rows = await run!.run({ language: 'python', script: SCRIPT }, ctx);
  console.log(`run_script ${((Date.now() - t) / 1000).toFixed(1)} s:`, rows.kind === 'ok' ? rows.output.split('\n')[1] : JSON.stringify(rows));
  const page = await (await request.access.get()).getFile('/work/probe-1/pages/results.html');
  if (page) writeFileSync('explore/flight/out/results-saved.html', page);
} finally {
  await browser.close();
  await request.close();
  if (machineId) {
    await smol.remove(machineId);
    const all = (await (await fetch('https://api.smolmachines.com/v1/checkpoints', { headers: { authorization: `Bearer ${process.env.SMOLMACHINES_API_KEY}` } })).json()) as { checkpoints?: { id: string; machineId?: string }[] };
    for (const cp of all.checkpoints ?? []) if (cp.machineId === machineId) for (let n = 0; n < 20 && !(await smol.deleteCheckpoint(cp.id)); n++) await new Promise((r) => setTimeout(r, 2000));
    console.log('probe machine deleted');
  }
}
