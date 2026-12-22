// One tool job, end to end: Claude Code headless in a fresh smol machine writes a recipe, and
// Browsy's own test decides whether it is published on trial. The part D trial is the default job:
// a trivial recipe for the public test site.
//
//   node scripts/tool-job.ts            the trial
//   node scripts/tool-job.ts --check    only checks the setup: image, credential and its hosts, keys; changes nothing
//   node scripts/tool-job.ts --clean    deletes tool-job machines; only when no job is running
//
// Reads from .env: SMOLMACHINES_API_KEY, NOTTE_API_KEY, BROWSY_TOOL_IMAGE (the reference
// scripts/smol-image.ts printed), BROWSY_TOOL_CREDENTIAL (default claude-oauth), BROWSY_TOOL_MEMORY_MB
// (default 2048), BROWSY_TOOL_MODEL (Claude Code's default when unset), BROWSY_DATA_DIR (default data).
// The job's trace goes to <data>/monitor, so the Trace screen shows it; the recipe goes to the library.
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { notteBrowser, startNotteSession } from '../src/browser/notte.ts';
import { smolClient } from '../src/jobs/smol.ts';
import { sharedLease } from '../src/computer/fileLease.ts';
import { waitForLiveIdle } from '../src/live.ts';
import { runToolJob, type ToolJobSpec } from '../src/jobs/toolJob.ts';
import { createMonitor } from '../src/monitor/index.ts';
import { openRecipeLibrary } from '../src/recipes/library.ts';

process.loadEnvFile(new URL('../.env', import.meta.url));
const env = process.env;
/** The model's address: the only host the sign-in token may be sent to (Claude Code's network page: "Claude API requests"). */
const MODEL_HOSTS = ['api.anthropic.com'];

const missing = ['SMOLMACHINES_API_KEY', 'NOTTE_API_KEY', 'BROWSY_TOOL_IMAGE'].filter((name) => !env[name]);
if (missing.length > 0) {
  console.error(`Set ${missing.join(', ')} in .env.`);
  process.exit(1);
}
const smol = smolClient({ apiKey: env.SMOLMACHINES_API_KEY!, baseUrl: env.SMOLMACHINES_BASE_URL || undefined });
const credential = env.BROWSY_TOOL_CREDENTIAL || 'claude-oauth';
const stored = (await smol.credentials()).find((c) => c.name === credential);
console.log(`Image: ${env.BROWSY_TOOL_IMAGE}`);
console.log(stored ? `Credential ${credential}: variable ${stored.envVar}, hosts ${stored.hosts.join(', ')}` : `Credential ${credential}: not in smol's secret store`);
const ready = stored?.envVar === 'CLAUDE_CODE_OAUTH_TOKEN' && stored.hosts.length === MODEL_HOSTS.length && stored.hosts.every((h) => MODEL_HOSTS.includes(h));
if (!ready) {
  console.error(`The credential must exist, set CLAUDE_CODE_OAUTH_TOKEN, and be bound to ${MODEL_HOSTS.join(', ')} only. Store it with:\n  node scripts/smol-credential.ts ${credential} --env CLAUDE_CODE_OAUTH_TOKEN --host ${MODEL_HOSTS.join(' --host ')}`);
  process.exit(1);
}
// A job's machine is deleted only when asked: it may belong to a job that is still running.
const jobMachines = await smol.list('owner=browsy-job');
if (process.argv.includes('--clean')) {
  for (const machine of jobMachines) await smol.remove(machine.id);
  console.log(`Deleted ${jobMachines.length} tool-job machine(s).`);
  process.exit(0);
}
if (jobMachines.length > 0) console.log(`A tool job's machine exists (${jobMachines.map((m) => m.id).join(', ')}): a job is running, or one was left behind (--clean deletes it).`);
if (process.argv.includes('--check')) {
  console.log(jobMachines.length > 0 ? 'Setup is ready, but a job is in the way.' : 'Setup is ready.');
  process.exit(0);
}

const job: ToolJobSpec = {
  id: randomUUID().slice(0, 8),
  site: 'the-internet.herokuapp.com',
  name: 'open_example',
  goal: 'Open one of the examples listed on the home page by its link text (an input such as "Checkboxes"), and return the heading and text of the page it opens.',
  startUrl: 'https://the-internet.herokuapp.com/',
};
const dataDir = env.BROWSY_DATA_DIR || 'data';
const monitor = await createMonitor({ env, dataDir });
// A tool job never runs while the live service has a request in flight (it also gives way on the machine lease while it runs).
await waitForLiveIdle();
const result = await runToolJob(job, {
  smol,
  image: env.BROWSY_TOOL_IMAGE!,
  credential,
  modelHosts: MODEL_HOSTS,
  resources: { cpus: 1, memoryMb: Number(env.BROWSY_TOOL_MEMORY_MB) || 2048 },
  testBrowser: () => startNotteSession({ apiKey: env.NOTTE_API_KEY! }),
  browser: notteBrowser({ apiKey: env.NOTTE_API_KEY!, proxies: false, pointer: false }),
  library: openRecipeLibrary({ file: join(dataDir, 'watch', 'recipes.jsonl') }),
  telemetry: monitor.telemetry,
  ...(env.BROWSY_TOOL_MODEL ? { model: env.BROWSY_TOOL_MODEL } : {}),
  log: console.log,
  // The same lock file the service's computers take, so the job never holds the machine a live request needs.
  lease: sharedLease(env),
});
await monitor.stop();
console.log(JSON.stringify({ job: job.id, status: result.status, reason: result.reason, recipe: result.recipe?.id, runs: result.runs?.map((r) => `${r.n}: ${r.detail}`), usage: result.usage }, null, 2));
if (result.summary) console.log(`\nClaude Code's summary:\n${result.summary}`);
console.log(`\nTrace: job-${job.id} (node web/scripts/panel.ts ${dataDir}, or the service's /monitor)`);
