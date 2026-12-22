// Builds the image of the agent's computer in smol: Alpine with Python 3, BeautifulSoup and lxml
// (for reading saved pages), and Node. The computer's network is blocked, so what a script needs must
// be in the image. The machine is stopped, exported to the account's registry as a .smolmachine, and deleted.
//
//   node scripts/computer-image.ts
//
// Reads SMOLMACHINES_API_KEY and SMOLMACHINES_BASE_URL from .env. Prints the export reply, whose
// reference goes in .env as BROWSY_COMPUTER_IMAGE.
import { smolClient } from '../src/jobs/smol.ts';
process.loadEnvFile(new URL('../.env', import.meta.url));
const apiKey = process.env.SMOLMACHINES_API_KEY;
if (!apiKey) throw new Error('SMOLMACHINES_API_KEY is not set in .env');
const smol = smolClient({ apiKey, baseUrl: process.env.SMOLMACHINES_BASE_URL || undefined });
const STEPS: Array<[string, string]> = [
  ['system packages', 'apk add --no-cache bash coreutils python3 py3-beautifulsoup4 py3-lxml nodejs'],
  ['work folder', 'mkdir -p /work'],
  ['python check', 'python3 -c "import bs4, lxml; print(bs4.__version__)"'],
  ['node --version', 'node --version'],
  ['timeout', 'timeout 1 sleep 5; echo "exit $?"'],
];
const t0 = Date.now();
const machine = await smol.create({
  // The export is named after the machine: browsy-computer:latest.
  name: 'browsy-computer',
  source: { type: 'image', reference: 'alpine:3.21' },
  resources: { cpus: 1, memoryMb: 1024 },
  // Only while building: the package mirror. The image's own registry is added by smol.
  network: { mode: 'allowCidrs', hosts: ['dl-cdn.alpinelinux.org'] },
  labels: { owner: 'browsy-image' },
});
console.log(`machine ${machine.id} ready in ${Date.now() - t0} ms`);
try {
  for (const [label, command] of STEPS) {
    const r = await smol.exec(machine.id, { command: ['sh', '-c', command], timeoutSeconds: 900 });
    console.log(`${label}: exit ${r.exitCode} in ${r.durationMs} ms ${(r.stdout + r.stderr).trim().split('\n').slice(-2).join(' | ').slice(0, 300)}`);
    if (r.exitCode !== 0) throw new Error(`${label} failed`);
  }
  await smol.stop(machine.id);
  console.log('stopped; exporting');
  console.log('export reply:', JSON.stringify(await smol.export(machine.id)));
} finally {
  const gone = await smol.remove(machine.id);
  console.log(`machine deleted; up ${gone.uptimeSeconds ?? '?'} s; total ${Math.round((Date.now() - t0) / 1000)} s`);
}
