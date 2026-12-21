// What CATScan costs a task: the same scripted task run with monitoring on and with MONITOR=off, ported
// from the CATS app's monitor-overhead.ts. The model, browser and stores are fakes that answer at once
// (scripted model, in-memory browser, in-memory event log and telemetry store), so a run is only Browsy's
// own work: the runner, the agent session, the supervisor, the event log and, when on, the spans.
//
//   node scripts/monitor-overhead.ts                             6 processes per side, 20 runs each
//   node scripts/monitor-overhead.ts --rounds 10 --runs 40 --warmup 10
//
// Each side runs in its own process, and the processes alternate (on, off, off, on, ...): the tracer's
// AsyncLocalStorage turns on promise hooks for the whole process, so "off" runs after an "on" run in one
// process would pay part of the cost. Each process has one monitor; each run gets a fresh event log,
// runner and model, built before the clock starts. The clock covers runner.start to runner.idle. What is
// left for monitor.flush() afterwards is timed apart. Every run must end "done" with all its actions, or
// the script exits 1.
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { BrowsyAgent } from '../src/agent/agent.ts';
import type { Action, BrowserProvider, ModelEndpoint, ModelReply, ModelRequest, TaskId, Tool } from '../src/contracts.ts';
import { LEVELS } from '../src/contracts.ts';
import { ChatModel } from '../src/models/chatModel.ts';
import { createRouter, endpointOf } from '../src/models/router.ts';
import { createMonitor, type Monitor } from '../src/monitor/index.ts';
import { createMemoryTelemetry } from '../src/monitor/store/memory.ts';
import { createRunner } from '../src/runner.ts';
import { openStore } from '../src/store.ts';

/** Real tasks, for scale: the IMAX runs took 1 to 6 minutes per agent (explore/imax/out). */
const REAL_TASK_MS = { 'one-minute task': 60_000, 'six-minute task': 360_000 };
const CHOICE = { endpoint: 'fake', model: 'claude-opus-5-5' };

/** A page about the size the real browser returns: 6,000 characters of text, 40 elements. */
const elements = Array.from({ length: 40 }, (_, i) => ({ ref: `e${i + 1}`, role: i % 4 === 0 ? 'button' : 'link', name: `Showtime ${i + 1}` }));
const pageText = Array.from({ length: 120 }, (_, i) => `Showtime ${i + 1}: 4:${String(i % 60).padStart(2, '0')} PM, $${12 + (i % 5)}.`).join(' ').slice(0, 6_000);

function browser(): BrowserProvider {
  return {
    name: 'fake',
    async open() {
      let url = 'https://shows.test/';
      let n = 0;
      return {
        async observe() {
          return { url, title: 'Showtimes', text: `${pageText} ${n}`, elements, fp: `${url}#${n}`, tabCount: 1, scrollY: 0 };
        },
        async act(action: Action) {
          n += 1;
          if (action.tool === 'navigate') url = action.url;
          return { ok: true };
        },
        async close() {},
      };
    },
  };
}

/** Navigate, two clicks, a search, a scroll, a second page, then the answer: 7 model calls, 6 actions. */
const SCRIPT: Array<[Action['tool'], Record<string, unknown>]> = [
  ['navigate', { url: 'https://shows.test/' }],
  ['click', { ref: 'e6' }],
  ['click', { ref: 'e10' }],
  ['type', { ref: 'e2', text: 'imax', submit: true }],
  ['scroll', { direction: 'down' }],
  ['navigate', { url: 'https://shows.test/seats' }],
];
const ANSWER = '4:05 PM is $12.';

/** One browser tool per action of the script: it does the action on the fake browser and answers in a line. */
const TOOLS: Tool[] = [...new Set(SCRIPT.map(([name]) => name))].map((name) => ({
  name,
  description: name,
  inputs: { type: 'object', properties: {} },
  family: 'browser',
  levels: LEVELS,
  scope: { kind: 'everywhere' },
  needsYes: false,
  answersLater: false,
  check: () => ({ ok: true }),
  async run(args, ctx) {
    const result = await ctx.browser?.act({ tool: name, ...args } as Action);
    return result?.ok ? { kind: 'ok', output: `${name}: ok.` } : { kind: 'error', errorClass: 'failed', message: `${name} failed` };
  },
}));

function endpoint(): ModelEndpoint {
  let turn = 0;
  return {
    name: 'fake',
    kind: 'anthropic',
    contextTokens: 200_000,
    async complete(_model: string, _req: ModelRequest): Promise<ModelReply> {
      const step = SCRIPT[turn];
      turn += 1;
      const usage = { input: 2_400 + 1_500 * turn, output: 180, cached: 1_500 * turn };
      return step ? { text: '', calls: [{ id: `call_${turn}`, name: step[0], args: step[1] }], usage, stop: 'tool' } : { text: ANSWER, calls: [], usage, stop: 'end' };
    },
  };
}

type Mode = 'on' | 'off';
interface Sample {
  mode: Mode;
  taskMs: number;
  flushMs: number;
  spans: number;
  modelCalls: number;
}

let seq = 0;

async function runOnce(mode: Mode, monitor: Monitor): Promise<Sample> {
  const log = monitor.events(openStore({ defaults: { lead: CHOICE, judge: CHOICE } }));
  const router = monitor.router(createRouter([endpoint()]));
  const agent = (): BrowsyAgent =>
    new BrowsyAgent(
      { name: 'orchestrator', level: 'orchestrator', instructions: 'You are Browsy.', model: new ChatModel({ endpoint: endpointOf(router, CHOICE.endpoint), model: CHOICE.model }), tools: TOOLS, team: { on: false } },
      { telemetry: monitor.telemetry },
    );
  const runner = createRunner({ store: log, browser: monitor.browser(browser()), agent, telemetry: monitor.telemetry });
  const taskId = `t${++seq}` as TaskId;
  log.append({ type: 'task.created', taskId, title: 'Showtime price', request: 'What does the 4:05 PM show cost?', channel: { kind: 'telegram', chatId: 1 }, model: CHOICE });
  (globalThis as { gc?: () => void }).gc?.();

  const t0 = performance.now();
  runner.start(taskId);
  await runner.idle();
  const t1 = performance.now();
  await monitor.flush();
  const t2 = performance.now();

  const task = log.state().tasks.get(taskId);
  const actions = log.events({ taskId }).filter((e) => e.type === 'step.tool').length;
  if (task?.status !== 'done' || actions !== SCRIPT.length) throw new Error(`MONITOR=${mode} run did not do the task: status ${task?.status}, ${actions} actions`);
  const traced = (await monitor.store?.listSpans(taskId)) ?? [];
  if ((mode === 'on') !== traced.length > 0) throw new Error(`MONITOR=${mode} wrote ${traced.length} spans`);
  return { mode, taskMs: t1 - t0, flushMs: t2 - t1, spans: traced.length, modelCalls: traced.filter((s) => s.kind === 'llm').length };
}

function quantile(xs: number[], q: number): number {
  const s = [...xs].sort((a, b) => a - b);
  const i = (s.length - 1) * q;
  const lo = Math.floor(i);
  const a = s[lo] ?? 0;
  const b = s[Math.min(lo + 1, s.length - 1)] ?? a;
  return a + (b - a) * (i - lo);
}
const median = (xs: number[]) => quantile(xs, 0.5);

/** 95% bootstrap interval of the difference of medians (on minus off), 2,000 resamples. */
function bootstrapDiff(on: number[], off: number[]): [number, number] {
  let state = 12345;
  const rand = () => (state = (Math.imul(state, 1103515245) + 12345) >>> 0) / 2 ** 32;
  const pick = (xs: number[]) => xs.map(() => xs[Math.floor(rand() * xs.length)] ?? 0);
  const diffs = Array.from({ length: 2_000 }, () => median(pick(on)) - median(pick(off)));
  return [quantile(diffs, 0.025), quantile(diffs, 0.975)];
}

function arg(name: string, fallback: number): number {
  const i = process.argv.indexOf(name);
  const n = i >= 0 ? Number(process.argv[i + 1]) : fallback;
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} needs a whole number`);
  return n;
}

/** One process, one side: warm-up runs, then timed runs, as JSON on stdout. */
async function child(mode: Mode, runs: number, warmup: number): Promise<void> {
  const write = process.stdout.write.bind(process.stdout);
  console.log = () => undefined;
  // One telemetry store and one monitor for the process, as the service has.
  const monitor = await createMonitor({ env: { MONITOR: mode, MONITOR_PAYLOADS: process.env.MONITOR_PAYLOADS }, dataDir: os.tmpdir(), codeVersion: 'overhead', store: createMemoryTelemetry() });
  const samples: Sample[] = [];
  try {
    for (let i = 0; i < warmup + runs; i++) {
      const s = await runOnce(mode, monitor);
      if (i >= warmup) samples.push(s);
    }
  } finally {
    await monitor.stop();
  }
  write(JSON.stringify(samples));
}

function spawnSide(mode: Mode, runs: number, warmup: number): Sample[] {
  const out = execFileSync(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), '--child', mode, '--runs', String(runs), '--warmup', String(warmup)], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
    maxBuffer: 64 * 2 ** 20,
  });
  return JSON.parse(out) as Sample[];
}

async function main(): Promise<void> {
  const runs = Math.max(1, arg('--runs', 20));
  const warmup = arg('--warmup', 5);
  const childAt = process.argv.indexOf('--child');
  if (childAt >= 0) return child(process.argv[childAt + 1] === 'off' ? 'off' : 'on', runs, warmup);
  const rounds = Math.max(1, arg('--rounds', 6));

  const samples: Sample[] = [];
  for (let r = 0; r < rounds; r++) {
    const order: Mode[] = r % 2 === 0 ? ['on', 'off'] : ['off', 'on'];
    for (const mode of order) samples.push(...spawnSide(mode, runs, warmup));
  }

  const on = samples.filter((s) => s.mode === 'on');
  const off = samples.filter((s) => s.mode === 'off');
  const ms = (x: number) => `${x.toFixed(2)} ms`;
  const row = (label: string, xs: number[]) => `${label.padEnd(22)} median ${ms(median(xs)).padStart(9)}   p90 ${ms(quantile(xs, 0.9)).padStart(9)}   range ${ms(Math.min(...xs))} to ${ms(Math.max(...xs))}`;
  const onMs = on.map((s) => s.taskMs);
  const offMs = off.map((s) => s.taskMs);
  const diff = median(onMs) - median(offMs);
  const [lo, hi] = bootstrapDiff(onMs, offMs);
  const spans = median(on.map((s) => s.spans));
  const flush = median(on.map((s) => s.flushMs));
  const calls = median(on.map((s) => s.modelCalls));
  const perSpan = (diff + flush) / spans;

  console.log(`CATScan overhead: ${on.length} runs per side, ${rounds} processes per side alternated, ${runs} timed runs each after ${warmup} warm-up runs.`);
  console.log(`${os.cpus().length} cores, load ${os.loadavg()[0]?.toFixed(2) ?? '-'}, node ${process.version}, gc between runs: ${process.execArgv.includes('--expose-gc') ? 'yes' : 'no'}.`);
  console.log(`The task: ${SCRIPT.length} browser actions on a 6,000-character page and a scripted answer: ${calls} model calls, ${spans} spans when on.\n`);
  console.log(row('task, MONITOR=off', offMs));
  console.log(row('task, monitoring on', onMs));
  console.log(row('recorder flush', on.map((s) => s.flushMs)));
  console.log(`\nDifference of medians: ${ms(diff)} per task (95% bootstrap interval ${ms(lo)} to ${ms(hi)}), ${((diff / median(offMs)) * 100).toFixed(0)}% of the fake task.`);
  console.log(`With the flush: ${ms(diff + flush)} per task, ${ms(perSpan)} per span.`);
  console.log('\nThe model, browser and stores are fakes that answer at once, so that percentage compares CATScan with');
  console.log("Browsy's own work only. A real task waits seconds on every model call and page.");
  for (const [label, real] of Object.entries(REAL_TASK_MS)) {
    console.log(`  Against a ${label}: ${(((diff + flush) / real) * 100).toFixed(3)}% for these ${spans} spans.`);
  }
}

main().then(
  () => process.exit(0),
  (err: unknown) => {
    console.error(`monitor-overhead failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    process.exit(1);
  },
);
