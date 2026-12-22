// The dispatcher's single-job path: one tool job, one fresh smol machine. Bundle the workspace;
// open a fresh test browser; create a machine from the Claude Code image with the sign-in token
// bound as a credential (the guest holds a placeholder) and the network limited to the model's
// address and the test browser's; send the bundle; run Claude Code headless; watch it; read back
// only the recipe and the summary; delete the machine; run Browsy's own recipe test outside the
// machine; publish on trial or reject. The recipe comes back as data and is parsed, never run as code. Each step is a span of the job's trace.
//
// No turn, time or spend limit, by the owner's rule. A job that writes nothing new for `stuckMs` is
// stopped as stuck.
import type { MachineLease } from '../computer/lease.ts';
import type { BrowserProvider, Recipe, RecipeTestRun } from '../contracts.ts';
import type { Telemetry } from '../monitor/Telemetry.ts';
import type { FileRecipeLibrary } from '../recipes/library.ts';
import { parseRecipeDraft } from '../recipes/parse.ts';
import { admit } from '../recipes/test.ts';
import { buildBundle, type ToolJobSpec } from './bundle.ts';
import { SmolError, type Smol } from './smol.ts';

export type { ToolJobSpec } from './bundle.ts';

export type ToolJobDeps = {
  smol: Smol;
  /** The .smolmachine reference scripts/smol-image.ts printed. */
  image: string;
  /** The stored credential that holds the sign-in token. */
  credential: string;
  /** Hosts the model is reached at; the credential must be bound to these and no others. */
  modelHosts: string[];
  resources: { cpus: number; memoryMb: number };
  /** A fresh browser for Claude Code to test against from inside the machine. */
  testBrowser: () => Promise<{ cdpUrl: string; stop(): Promise<void> }>;
  /** Where Browsy's own test runs, outside the machine: a fresh browser per run. */
  browser: BrowserProvider;
  library: FileRecipeLibrary;
  telemetry: Telemetry;
  model?: string;
  stuckMs?: number;
  pollMs?: number;
  log?: (line: string) => void;
  /**
   * The machine lease the service's computers take too (src/computer/fileLease.ts). The job takes it as
   * background work before its machine exists, and while it runs gives way to a live task: it pauses
   * its machine (Claude Code frozen as it is), lets go, waits its turn, then resumes.
   */
  lease?: MachineLease;
};

/** How often a running job looks for a live task waiting for the machine. A live task waits 5 s. */
const YIELD_CHECK_MS = 250;

export type ToolJobResult = {
  status: 'published' | 'rejected' | 'unknown';
  reason: string;
  recipe?: Recipe;
  runs?: RecipeTestRun[];
  summary?: string;
  /** What the run took: wall time, Claude Code's own report, and the machine's peak memory and cost. */
  usage: { ms: number; claudeMs?: number; turns?: number; claudeCostUsd?: number; peakMemoryMb?: number; memoryLimitMb?: number; machineCostMicros?: number; uptimeSeconds?: number };
};

const JOB_DIR = '/workspace/job';
const STUCK_MS = 10 * 60_000;
const POLL_MS = 5_000;

const hostOf = (url: string): string => new URL(url.replace(/^ws/, 'http')).hostname;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The final `result` line of Claude Code's stream-json output, when it got that far. */
function resultOf(stream: string): { is_error?: boolean; result?: string; total_cost_usd?: number; num_turns?: number; duration_ms?: number; subtype?: string } | undefined {
  for (const line of stream.trim().split('\n').reverse()) {
    try {
      const event = JSON.parse(line) as { type?: string };
      if (event.type === 'result') return event as ReturnType<typeof resultOf>;
    } catch {
      // A line cut short is skipped.
    }
  }
  return undefined;
}

type Out = { recipe: string | null; summary: string | null; claude?: ReturnType<typeof resultOf>; stuck: boolean; lost?: boolean };

/** A machine deleted under the job (smol answers 404) ends it as lost, not as a crash. */
async function watched(fn: () => Promise<Out>): Promise<Out> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof SmolError && err.status === 404) return { recipe: null, summary: null, stuck: false, lost: true };
    throw err;
  }
}

export async function runToolJob(job: ToolJobSpec, deps: ToolJobDeps): Promise<ToolJobResult> {
  const { smol, telemetry } = deps;
  const log = deps.log ?? (() => undefined);
  const stuckMs = deps.stuckMs ?? STUCK_MS;
  const pollMs = deps.pollMs ?? POLL_MS;
  const started = Date.now();
  const usage: ToolJobResult['usage'] = { ms: 0 };
  const step = <T>(name: string, attrs: Record<string, unknown>, fn: () => Promise<T>): Promise<T> => telemetry.span({ kind: 'tool', name, site: job.site, attrs }, () => fn());

  return telemetry.trace({ traceId: `job-${job.id}`, name: `Recipe job: ${job.name} on ${job.site}`, agent: 'tool job', attrs: { job: job.id } }, async () => {
    // The token must reach the model's address and nothing else; a credential bound wider is refused.
    const stored = (await smol.credentials()).find((c) => c.name === deps.credential);
    if (!stored) return { status: 'rejected', reason: `No credential "${deps.credential}" in smol's secret store.`, usage };
    const wider = stored.hosts.filter((host) => !deps.modelHosts.includes(host));
    if (wider.length > 0) return { status: 'rejected', reason: `Credential "${deps.credential}" is bound to ${wider.join(', ')} too; bind it to ${deps.modelHosts.join(', ')} only.`, usage };

    // One job at a time: a machine of another job means that job is still running, or was left behind.
    const running = await smol.list('owner=browsy-job');
    if (running.length > 0) return { status: 'rejected', reason: `Another tool job's machine exists (${running.map((m) => m.id).join(', ')}). If no job is running, delete it with: node scripts/tool-job.ts --clean`, usage };

    const files = buildBundle(job);
    let release = deps.lease ? await step('machine lease', {}, () => deps.lease!.acquire('background')) : () => undefined;
    const test = await step('test browser', {}, () => deps.testBrowser());
    let machineId: string | undefined;
    let out: Out = { recipe: null, summary: null, stuck: false };
    try {
      const network = { mode: 'allowCidrs' as const, hosts: [...deps.modelHosts, hostOf(test.cdpUrl)] };
      const machine = await step('machine create', { image: deps.image, network: network.hosts, memoryMb: deps.resources.memoryMb }, () =>
        smol.create({ name: `browsy-job-${job.id}`, source: { type: 'smolmachine', reference: deps.image }, resources: deps.resources, network, credentials: [deps.credential], labels: { owner: 'browsy-job', job: job.id } }),
      );
      machineId = machine.id;
      const id = machine.id;
      await step('bundle upload', { files: files.size }, async () => {
        for (const [path, text] of files) await smol.putFile(id, `${JOB_DIR}/${path}`, text);
        await smol.exec(id, { command: ['sh', '-c', `mkdir -p ${JOB_DIR}/out && chown -R agent:agent ${JOB_DIR}`] });
      });

      // Options from Claude Code's headless and CLI reference pages: -p runs once without asking, the
      // listed tools are allowed without a prompt, stream-json (with --verbose) ends with a result line.
      const claude = [
        'claude -p "$(cat BRIEF.md)"',
        '--output-format stream-json --verbose',
        '--allowedTools "Read,Write,Edit,Glob,Grep,Bash"',
        ...(deps.model ? [`--model ${deps.model}`] : []),
        '> out/stream.jsonl 2> out/stderr.txt; echo $? > out/exit',
      ].join(' ');
      const env = { TEST_CDP_URL: test.cdpUrl, HOME: '/home/agent', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' };
      out = await step('claude code', { model: deps.model ?? 'default' }, async () => watched(async () => {
        const t0 = Date.now();
        await smol.exec(id, { command: ['sh', '-c', claude], cwd: JOB_DIR, env, user: 'agent', background: true });
        let size = -1;
        let quietSince = Date.now();
        let stuck = false;
        for (;;) {
          for (let slept = 0; slept < pollMs; slept += YIELD_CHECK_MS) {
            if (deps.lease?.liveWaiting()) {
              const lease = deps.lease;
              await step('machine yield', {}, async () => {
                await smol.pause(id);
                release();
                release = await lease.acquire('background');
                await smol.resume(id);
              });
              // The time paused is not time Claude Code was silent.
              quietSince = Date.now();
            }
            await sleep(Math.min(YIELD_CHECK_MS, pollMs - slept));
          }
          const metrics = await smol.metrics(id).catch(() => undefined);
          const memory = metrics?.rssMb ?? metrics?.memoryMb;
          if (memory !== undefined) usage.peakMemoryMb = Math.max(usage.peakMemoryMb ?? 0, memory);
          if (metrics?.memoryLimitMb !== undefined) usage.memoryLimitMb = metrics.memoryLimitMb;
          if ((await smol.getFile(id, `${JOB_DIR}/out/exit`)) !== null) break;
          const now = Number((await smol.exec(id, { command: ['sh', '-c', `cat ${JOB_DIR}/out/stream.jsonl 2>/dev/null | wc -c`] })).stdout.trim()) || 0;
          if (now !== size) {
            size = now;
            quietSince = Date.now();
          } else if (Date.now() - quietSince > stuckMs) {
            stuck = true;
            await smol.exec(id, { command: ['sh', '-c', 'pkill -f claude || true'] });
            break;
          }
        }
        usage.claudeMs = Date.now() - t0;
        const stream = (await smol.getFile(id, `${JOB_DIR}/out/stream.jsonl`)) ?? '';
        const [recipe, summary] = await Promise.all(['recipe.json', 'summary.md'].map((name) => smol.getFile(id, `${JOB_DIR}/out/${name}`)));
        return { recipe: recipe ?? null, summary: summary ?? null, claude: resultOf(stream), stuck };
      }));
    } finally {
      if (machineId) {
        const id = machineId;
        const gone = await step('machine delete', {}, () => smol.remove(id)).catch((err: unknown) => (log(`Could not delete machine ${id}: ${String(err)}`), {} as { costMicros?: number; uptimeSeconds?: number }));
        usage.machineCostMicros = gone.costMicros;
        usage.uptimeSeconds = gone.uptimeSeconds;
      }
      await test.stop().catch(() => undefined);
      release();
    }

    usage.turns = out.claude?.num_turns;
    usage.claudeCostUsd = out.claude?.total_cost_usd;
    const done = (status: ToolJobResult['status'], reason: string, more: Partial<ToolJobResult> = {}): ToolJobResult => ({ status, reason, usage: { ...usage, ms: Date.now() - started }, ...(out.summary ? { summary: out.summary } : {}), ...more });
    if (out.lost) return done('unknown', 'The machine was deleted while Claude Code ran.');
    if (out.stuck) return done('unknown', `Claude Code wrote nothing for ${Math.round(stuckMs / 1000)} s and was stopped.`);
    if (!out.claude) return done('unknown', 'Claude Code ended without a result line.');
    if (out.claude.is_error) return done('rejected', `Claude Code ended in an error: ${String(out.claude.result ?? out.claude.subtype).slice(0, 300)}`);
    if (!out.recipe) return done('rejected', 'Claude Code did not write out/recipe.json.');

    let json: unknown;
    try {
      json = JSON.parse(out.recipe);
    } catch {
      return done('rejected', 'out/recipe.json is not JSON.');
    }
    const parsed = parseRecipeDraft(json, { trace: `job-${job.id}` });
    if (!parsed.ok) return done('rejected', `out/recipe.json is not a recipe: ${parsed.message}`);
    // The job names the recipe and its site; what Claude Code wrote there does not widen either.
    const draft = { ...parsed.value, name: job.name, scope: { kind: 'site' as const, host: job.site } };
    const admission = await step('recipe_test', { recipe: job.name }, () => admit(draft, { library: deps.library, browser: deps.browser }));
    if (admission.verdict === 'fail') return done('rejected', `Browsy's test failed: ${admission.runs.map((run) => `${run.n}: ${run.detail}`).join('; ')}`, { recipe: admission.recipe, runs: admission.runs });
    return done('published', `${admission.recipe.id} passed 3 of 3 and is on trial.`, { recipe: admission.recipe, runs: admission.runs });
  });
}
