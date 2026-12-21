// Builds the tool-job image in smol: a node:22-alpine machine gets bash and git, a user
// "agent" who owns /workspace, and Claude Code from npm; the machine is stopped, exported to the
// account's registry as a .smolmachine, and deleted. smol has no image build API, so this is how.
//
//   node scripts/smol-image.ts
//
// Reads SMOLMACHINES_API_KEY and SMOLMACHINES_BASE_URL from .env. Prints the export reply, whose
// reference goes in .env as BROWSY_TOOL_IMAGE. Claude Code's install steps are from its setup page:
// `npm install -g @anthropic-ai/claude-code`, Node 18 or later, and on Alpine `bash` (it needs bash or zsh).
import { smolClient } from '../src/jobs/smol.ts';

process.loadEnvFile(new URL('../.env', import.meta.url));
const apiKey = process.env.SMOLMACHINES_API_KEY;
if (!apiKey) throw new Error('SMOLMACHINES_API_KEY is not set in .env');
const smol = smolClient({ apiKey, baseUrl: process.env.SMOLMACHINES_BASE_URL || undefined });

const STEPS: Array<[string, string, string?]> = [
  ['system packages', 'apk add --no-cache bash git'],
  ['user agent', 'adduser -D -s /bin/bash agent && mkdir -p /workspace && chown agent:agent /workspace'],
  ['Claude Code', 'npm install -g @anthropic-ai/claude-code@latest'],
  ['claude --version', 'claude --version', 'agent'],
  ['node --version', 'node --version', 'agent'],
];

const t0 = Date.now();
const machine = await smol.create({
  // The export is named after the machine: browsy-claude:latest.
  name: 'browsy-claude',
  source: { type: 'image', reference: 'node:22-alpine' },
  resources: { cpus: 2, memoryMb: 2048 },
  // Only while building: the package mirrors. The image's own registry is added by smol.
  network: { mode: 'allowCidrs', hosts: ['cdn.alpinelinux.org', 'registry.npmjs.org', 'downloads.claude.ai'] },
  labels: { owner: 'browsy-image' },
});
console.log(`machine ${machine.id} ready in ${Date.now() - t0} ms`);
try {
  for (const [label, command, user] of STEPS) {
    const r = await smol.exec(machine.id, { command: ['sh', '-c', command], ...(user ? { user } : {}), timeoutSeconds: 900 });
    console.log(`${label}: exit ${r.exitCode} in ${r.durationMs} ms ${(r.stdout + r.stderr).trim().split('\n').slice(-2).join(' | ').slice(0, 300)}`);
    if (r.exitCode !== 0) throw new Error(`${label} failed`);
  }
  await smol.stop(machine.id);
  console.log('stopped; exporting');
  console.log('export reply:', JSON.stringify(await smol.export(machine.id)));
} finally {
  const gone = await smol.remove(machine.id);
  console.log(`machine deleted; cost ${gone.costMicros ?? '?'} micro-dollars, up ${gone.uptimeSeconds ?? '?'} s; total ${Math.round((Date.now() - t0) / 1000)} s`);
}
