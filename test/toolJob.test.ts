// The tool job's single path against a fake smol: what the machine is made with, what goes in and
// comes out, that the machine is always deleted, and that Browsy's own test decides publication.
// The bundle's harness is also run as it is, against real Chrome, to show it needs nothing else.
import type { MachineLease } from '../src/computer/lease.ts';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { findChrome, launchChrome, localChrome } from '../src/browser/local.ts';
import { buildBundle, type ToolJobSpec } from '../src/jobs/bundle.ts';
import { SmolError, type Credential, type ExecResult, type Machine, type MachineSpec, type Smol } from '../src/jobs/smol.ts';
import { runToolJob } from '../src/jobs/toolJob.ts';
import { createMonitor } from '../src/monitor/index.ts';
import { createMemoryTelemetry } from '../src/monitor/store/memory.ts';
import { openRecipeLibrary } from '../src/recipes/library.ts';
import { startSite } from './site.ts';

const skip = findChrome() ? false : 'Chrome not found: install Google Chrome or set BROWSY_CHROME';

/** A recipe for the local test site, as Claude Code would write it: data, with its own say on scope that the job overrides. */
const RECIPE = (site: string) => ({
  name: 'whatever_claude_called_it',
  scope: { kind: 'everywhere' },
  problem: 'Agents typed into Search without submitting.',
  description: 'Searches the test shop.',
  inputs: [{ name: 'search', description: 'What to search for', required: true }],
  steps: [
    { kind: 'go_to', url: { text: `${site}/` } },
    { kind: 'type', target: { role: 'textbox', name: { text: 'Search' } }, value: { input: 'search' }, submit: true },
    { kind: 'wait_for', text: { text: 'You searched for' } },
  ],
  test: { startUrl: `${site}/`, inputs: { search: 'red shoes' }, success: 'You searched for: red shoes' },
});

type Writes = 'recipe' | 'nothing' | 'error';

/** smol in memory: machines, their files, and a `claude` run that writes what `writes` says. */
function fakeSmol(site: string, opts: { writes?: Writes; credential?: Credential; running?: Machine[]; vanish?: boolean } = {}) {
  const made: MachineSpec[] = [];
  const execs: Array<{ id: string; command: string | string[]; env?: Record<string, string>; user?: string; cwd?: string; background?: boolean }> = [];
  const files = new Map<string, string>();
  const removed: string[] = [];
  const credential = opts.credential ?? { name: 'claude-oauth', envVar: 'CLAUDE_CODE_OAUTH_TOKEN', hosts: ['api.anthropic.com'], createdAt: 't', updatedAt: 't' };
  const ok = (stdout = ''): ExecResult => ({ stdout, stderr: '', exitCode: 0, durationMs: 1 });
  const out = (name: string, text: string): void => void files.set(`/workspace/job/out/${name}`, text);
  const smol: Smol = {
    async create(spec) {
      made.push(spec);
      return { id: `mach-${made.length}`, state: 'started', source: spec.source };
    },
    async exec(id, req) {
      execs.push({ id, ...req });
      const command = Array.isArray(req.command) ? req.command.join(' ') : req.command;
      if (command.includes('claude -p')) {
        const result = { type: 'result', subtype: 'success', is_error: opts.writes === 'error', result: opts.writes === 'error' ? 'Invalid API key' : 'done', num_turns: 7, total_cost_usd: 0.12, duration_ms: 40_000 };
        out('stream.jsonl', `${JSON.stringify({ type: 'system', subtype: 'init' })}\n${JSON.stringify(result)}\n`);
        if (opts.writes === undefined || opts.writes === 'recipe') {
          out('recipe.json', JSON.stringify(RECIPE(site)));
          out('summary.md', 'Types into Search and submits. The harness passed.');
        }
        out('exit', '0\n');
      }
      if (command.includes('wc -c')) return ok(String(files.get('/workspace/job/out/stream.jsonl')?.length ?? 0));
      return ok();
    },
    async putFile(_id, path, body) {
      files.set(path, typeof body === 'string' ? body : Buffer.from(body).toString('utf8'));
    },
    async getFile(_id, path) {
      if (opts.vanish) throw new SmolError(404, 'smol GET file: 404 machine not found');
      return files.get(path) ?? null;
    },
    metrics: async () => ({ rssMb: 612, memoryLimitMb: 2048 }),
    stop: async () => undefined,
    async remove(id) {
      removed.push(id);
      return { costMicros: 3000, uptimeSeconds: 60 };
    },
    pause: async () => undefined,
    resume: async () => undefined,
    checkpoints: async () => [],
    deleteCheckpoint: async () => true,
    export: async () => ({}),
    list: async () => opts.running ?? [],
    credentials: async () => [credential],
  };
  return { smol, made, execs, files, removed };
}

async function setup(t: import('node:test').TestContext) {
  const site = await startSite();
  const store = createMemoryTelemetry();
  const monitor = await createMonitor({ env: { MONITOR: 'on' }, dataDir: mkdtempSync(join(tmpdir(), 'browsy-job-')), store });
  const library = openRecipeLibrary();
  const stopped: string[] = [];
  t.after(() => site.close());
  const job: ToolJobSpec = { id: 'j1', site: '127.0.0.1', name: 'shop_search', goal: 'Search the shop.', startUrl: `${site.url}/` };
  const deps = (smol: Smol) => ({
    smol,
    image: 'registry.smolmachines.com/tenants/t/browsy-claude:latest',
    credential: 'claude-oauth',
    modelHosts: ['api.anthropic.com'],
    resources: { cpus: 1, memoryMb: 2048 },
    testBrowser: async () => ({ cdpUrl: 'wss://connect.notte.test/cdp/s-1', stop: async () => void stopped.push('test browser') }),
    browser: localChrome({ headless: true }),
    library,
    telemetry: monitor.telemetry,
    pollMs: 1,
  });
  return { site, store, monitor, library, stopped, job, deps };
}

test('a job runs Claude Code in a fresh machine bound to the model address, and the recipe it writes is published after Browsy tests it', { skip, timeout: 120_000 }, async (t) => {
  const { site, store, monitor, library, stopped, job, deps } = await setup(t);
  const fake = fakeSmol(site.url);
  const result = await runToolJob(job, deps(fake.smol));

  assert.equal(result.status, 'published', result.reason);
  assert.deepEqual(result.runs?.map((r) => r.passed), [true, true, true]);
  assert.deepEqual([result.recipe?.id, result.recipe?.status, result.recipe?.on, result.recipe?.scope], ['shop_search@1', 'trial', true, { kind: 'site', host: '127.0.0.1' }]);
  assert.equal(library.recipesFor('127.0.0.1')[0]?.from.trace, 'job-j1');
  assert.deepEqual([result.usage.turns, result.usage.claudeCostUsd, result.usage.peakMemoryMb, result.usage.machineCostMicros], [7, 0.12, 612, 3000]);

  // The machine: the image, the credential by name, and only the model's and the test browser's hosts.
  assert.equal(fake.made.length, 1);
  const [spec] = fake.made;
  assert.deepEqual(spec?.source, { type: 'smolmachine', reference: 'registry.smolmachines.com/tenants/t/browsy-claude:latest' });
  assert.deepEqual(spec?.credentials, ['claude-oauth']);
  assert.deepEqual(spec?.network, { mode: 'allowCidrs', hosts: ['api.anthropic.com', 'connect.notte.test'] });
  // Claude Code runs as the agent user in the job folder, with the test browser's address and no token.
  const claude = fake.execs.find((e) => String(e.command).includes('claude -p'));
  assert.deepEqual([claude?.user, claude?.cwd, claude?.background, claude?.env?.TEST_CDP_URL], ['agent', '/workspace/job', true, 'wss://connect.notte.test/cdp/s-1']);
  assert.ok(claude && !('CLAUDE_CODE_OAUTH_TOKEN' in (claude.env ?? {})));
  assert.ok(['BRIEF.md', 'harness/test.ts', 'harness/src/browser/session.ts', 'harness/src/recipes/replay.ts', 'examples/search_shop.json'].every((p) => fake.files.has(`/workspace/job/${p}`)));
  assert.deepEqual([fake.removed, stopped], [['mach-1'], ['test browser']]);

  // Each step is a span of the job's trace.
  await monitor.flush();
  // The fake answers at once, so start times tie: compared as a set.
  const names = (await store.listSpans('job-j1')).filter((s) => s.kind === 'tool').map((s) => s.name).sort();
  assert.deepEqual(names, ['bundle upload', 'claude code', 'machine create', 'machine delete', 'recipe_test', 'test browser']);
});

test('a job is refused before any machine when the credential reaches more than the model address', { skip }, async (t) => {
  const { site, job, deps } = await setup(t);
  const fake = fakeSmol(site.url, { credential: { name: 'claude-oauth', hosts: ['api.anthropic.com', 'platform.claude.com'], createdAt: 't', updatedAt: 't' } });
  const result = await runToolJob(job, deps(fake.smol));
  assert.equal(result.status, 'rejected');
  assert.match(result.reason, /platform\.claude\.com too/);
  assert.equal(fake.made.length, 0);
});

test('the machine is deleted and nothing is published when Claude Code fails or writes no recipe', { skip }, async (t) => {
  const { site, library, job, deps } = await setup(t);
  for (const [writes, reason] of [['error', /Invalid API key/], ['nothing', /did not write out\/recipe\.json/]] as const) {
    const fake = fakeSmol(site.url, { writes });
    const result = await runToolJob(job, deps(fake.smol));
    assert.equal(result.status, 'rejected');
    assert.match(result.reason, reason);
    assert.deepEqual(fake.removed, ['mach-1']);
  }
  assert.equal(library.versions().length, 0);
});

test("the bundle's harness replays a recipe against a real browser with nothing but the bundle", { skip, timeout: 60_000 }, async (t) => {
  const site = await startSite();
  const chrome = await launchChrome({ headless: true });
  const dir = mkdtempSync(join(tmpdir(), 'browsy-bundle-'));
  t.after(async () => {
    await chrome.close();
    await site.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const files = buildBundle({ id: 'j1', site: '127.0.0.1', name: 'shop_search', goal: 'Search the shop.', startUrl: `${site.url}/` });
  files.set('out/recipe.json', JSON.stringify({ ...RECIPE(site.url), scope: { kind: 'site', host: '127.0.0.1' } }));
  for (const [path, text] of files) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  const { stdout } = await promisify(execFile)(process.execPath, ['harness/test.ts'], { cwd: dir, env: { ...process.env, TEST_CDP_URL: chrome.cdpUrl } });
  const line = JSON.parse(stdout.trim().split('\n').at(-1) ?? '{}') as { passed?: boolean; title?: string };
  assert.deepEqual([line.passed, line.title], [true, 'Results']);
});

test("a job does not start while another job's machine exists, and leaves that machine alone", { skip }, async (t) => {
  const { site, job, deps } = await setup(t);
  const fake = fakeSmol(site.url, { running: [{ id: 'mach-other', state: 'started', source: { type: 'smolmachine', reference: 'x' } }] });
  const result = await runToolJob(job, deps(fake.smol));
  assert.equal(result.status, 'rejected');
  assert.match(result.reason, /mach-other/);
  assert.deepEqual([fake.made.length, fake.removed], [0, []]);
});

test('a machine deleted under a running job ends it as unknown, and the test browser is still stopped', { skip }, async (t) => {
  const { site, stopped, job, deps } = await setup(t);
  const fake = fakeSmol(site.url, { vanish: true });
  const result = await runToolJob(job, deps(fake.smol));
  assert.equal(result.status, 'unknown');
  assert.match(result.reason, /deleted while Claude Code ran/);
  assert.deepEqual(stopped, ['test browser']);
});

test('a job takes the machine lease as background work and gives way to a live task: its machine paused, the lease let go, then back', { skip, timeout: 120_000 }, async (t) => {
  const { site, job, deps } = await setup(t);
  const fake = fakeSmol(site.url);
  const order: string[] = [];
  fake.smol.pause = async (id) => void order.push(`pause ${id}`);
  fake.smol.resume = async (id) => void order.push(`resume ${id}`);
  let liveWants = 1;
  const lease: MachineLease = {
    held: () => true,
    liveWaiting: () => liveWants-- > 0,
    async acquire(priority) {
      order.push(`acquire ${priority}`);
      return () => void order.push('release');
    },
  };
  const result = await runToolJob(job, { ...deps(fake.smol), lease, pollMs: 300 });
  assert.equal(result.status, 'published', result.reason);
  assert.deepEqual(order, ['acquire background', 'pause mach-1', 'release', 'acquire background', 'resume mach-1', 'release']);
});

