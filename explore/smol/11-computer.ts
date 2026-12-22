// 11. The agent's computer on real smol: made from the computer image with the network blocked, a
// Python script with BeautifulSoup runs in a session folder, the machine is paused at the end and
// resumed the next time with its files, and a hung script is stopped. The machine is deleted after.
process.loadEnvFile('.env');
import { createComputers, type Owner } from '../../src/computer/computers.ts';
import { sharedLease } from '../../src/computer/fileLease.ts';
import { smolClient } from '../../src/jobs/smol.ts';

const smol = smolClient({ apiKey: process.env.SMOLMACHINES_API_KEY ?? '' });
const computers = createComputers({ smol, lease: sharedLease(), image: { type: 'smolmachine', reference: process.env.BROWSY_COMPUTER_IMAGE ?? '' } });
const owner: Owner = { kind: 'user', user: `probe-${Date.now()}` };
let id = '';
const t = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
const t0 = Date.now();
try {
  const c = await computers.for(owner);
  id = c.machineId;
  console.log(t(), 'made', id.slice(0, 12));
  await c.putFile(`${c.folder('s-1')}/page.html`, '<html><body><div class="card"><b>IndiGo</b> 6E-1 07:15</div><div class="card"><b>Air India</b> AI-2 13:00</div></body></html>');
  const r = await c.run('s-1', { language: 'python', script: 'import json\nfrom bs4 import BeautifulSoup\nsoup = BeautifulSoup(open("page.html").read(), "lxml")\nprint(json.dumps([d.get_text(" ", strip=True) for d in soup.select(".card")]))' });
  console.log(t(), 'python exit', r.exitCode, 'out', r.stdout.trim(), r.stderr.trim().slice(0, 200));
  const net = await c.run('s-1', { language: 'sh', script: 'wget -q -T 5 -O- https://example.com >/dev/null && echo reached || echo blocked' });
  console.log(t(), 'network:', net.stdout.trim());
  const hung = await c.run('s-1', { language: 'sh', script: 'sleep 30', timeoutSeconds: 2 });
  console.log(t(), 'hung script exit', hung.exitCode, '(124 = stopped by timeout)');
  await computers.release(owner);
  console.log(t(), 'released (paused)', (await smol.list(`browsy-owner=${(await import('../../src/computer/computers.ts')).ownerKey(owner)}`))[0]?.state);
  const again = await computers.for(owner);
  console.log(t(), 'again', again.machineId === id ? 'same machine' : 'NEW machine', '| folder after request end:', await again.getFile(`${again.folder('s-1')}/page.html`) === null ? 'gone' : 'still there');
  await again.putFile('/home/keep.txt', 'kept');
  await computers.release(owner);
  const third = await computers.for(owner);
  console.log(t(), 'file outside session folders after pause/resume:', await third.getFile('/home/keep.txt'));
  await computers.release(owner);
} finally {
  if (id) {
    for (const cp of await smol.checkpoints(id).catch(() => [])) for (let n = 0; n < 20 && !(await smol.deleteCheckpoint(cp)); n++) await new Promise((r) => setTimeout(r, 2000));
    await smol.remove(id);
    // The machine's own list can miss the last pause's checkpoint; the account's list has it.
    const all = (await (await fetch('https://api.smolmachines.com/v1/checkpoints', { headers: { authorization: `Bearer ${process.env.SMOLMACHINES_API_KEY}` } })).json()) as { checkpoints?: { id: string; machineId?: string }[] };
    for (const cp of all.checkpoints ?? []) if (cp.machineId === id) await smol.deleteCheckpoint(cp.id);
    console.log(t(), 'deleted');
  }
}
