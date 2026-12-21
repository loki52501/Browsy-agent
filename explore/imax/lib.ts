// Multi-screen test: one lead agent finds the IMAX showtimes, then one worker agent per showtime checks the
// back row, each in its own Notte browser, all at once. No personal details, no purchase.
//
// Monitoring: each run is one CATScan trace, wrapped by run(). The run is the orchestrator, each lead a
// subordinate under it, and each worker sits under the lead whose findings started it (agent(..., under)).
// Spans go to <IMAX_OUT>/monitor; print the newest run with: node scripts/monitor-report.ts last --data explore/imax/out
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runTask } from '../../src/agent/loop.ts';
import { notteBrowser } from '../../src/browser/notte.ts';
import type { BrowserProvider, EventBody, Inbox, ModelChoice, ModelReply, ModelRequest, Task, TaskId, TaskOutcome } from '../../src/contracts.ts';
import { createRouter, endpointsFromEnv } from '../../src/models/router.ts';
import { createMonitor } from '../../src/monitor/index.ts';
import { traceTaskDeps } from '../../src/monitor/taps/task.ts';

if (existsSync('.env')) process.loadEnvFile('.env');
export const env = process.env;
const router = createRouter(endpointsFromEnv(env));
export const model = { endpoint: env.IMAX_ENDPOINT ?? 'openai', model: env.IMAX_MODEL ?? 'gpt-5.5' };
const TOKEN_CAP = Number(env.IMAX_TOKEN_CAP ?? 220_000);
export const OUT = env.IMAX_OUT ?? 'explore/imax/out';
mkdirSync(OUT, { recursive: true });
export const stamp = new Date().toISOString().replace(/[:.]/g, '-');
export const started = Date.now();
export const at = () => `${((Date.now() - started) / 1000).toFixed(0)}s`.padStart(4);
export const RULES = 'Never log in, never type any personal detail, never buy anything. If a page demands a login, phone number, email or payment, stop and call done saying so. If a pop-up covers the page, close it first (its close button may be an unnamed icon button). Never use ask_user.';
const inbox: Inbox = { drain: () => [], next: async () => 'Nobody is available. Do not get past this. Call done and say where you stopped.' };

export const monitor = await createMonitor({ env, dataDir: OUT, settings: () => ({ model: `${model.endpoint}:${model.model}` }) });
/** The trace of this run: one per process. */
export const runId = `imax-${stamp}`;

/** What every agent runs on. A scripted run swaps in a scripted model and local Chrome. */
export type Parts = {
  complete: (choice: ModelChoice, req: ModelRequest) => Promise<ModelReply>;
  browser: (onSession: (sessionId: string) => void) => BrowserProvider;
};
let parts: Parts = {
  complete: (choice, req) => router.complete(choice, req),
  browser: (onSession) => notteBrowser({ apiKey: env.NOTTE_API_KEY ?? '', proxies: false, onSession }),
};
export function useParts(next: Parts): void {
  parts = next;
}

/** Runs the whole run as one trace, then writes what is still queued. */
export function run<T>(name: string, work: () => Promise<T>): Promise<T> {
  return monitor.telemetry.trace({ traceId: runId, name, agent: name, attrs: { model: `${model.endpoint}:${model.model}` } }, work).finally(() => monitor.stop());
}

export type Result = { name: string; outcome: TaskOutcome; steps: number; input: number; cached: number; seconds: number; sessionId: string };

/** One agent. `under` names the agent (its task id, which is its name) whose findings started this one. */
export async function agent(name: string, request: string, maxSteps: number, under?: string): Promise<Result> {
  const log = join(OUT, `${stamp}-${name.replace(/[^a-z0-9]+/gi, '_')}.jsonl`);
  writeFileSync(log, '');
  const task: Task = { id: name as TaskId, title: name, request, channel: { kind: 'telegram', chatId: 0 }, status: 'running', model, steps: 0, createdAt: Date.now(), updatedAt: Date.now() };
  const abort = new AbortController();
  const use = { steps: 0, input: 0, cached: 0 };
  let sessionId = '';
  const begun = Date.now();
  const emit = (body: EventBody): void => {
    appendFileSync(log, JSON.stringify(body.type === 'browser.opened' ? { ...body, liveViewUrl: '<masked>' } : body) + '\n');
    if (body.type === 'step.model') {
      use.input += body.usage.input;
      use.cached += body.usage.cached ?? 0;
      if (use.input > TOKEN_CAP) abort.abort(new Error('token cap'));
    } else if (body.type === 'step.action') {
      use.steps += 1;
      const r = body.result;
      console.log(`${at()} [${name}] ${body.record.i}. ${(body.record.label ?? body.action.tool).slice(0, 60)} -> ${r.ok ? body.record.effect : 'FAIL ' + r.errorClass} | ${body.record.urlAfter.replace('https://www.fandango.com', '').slice(0, 50)}`);
    } else if (body.type === 'anomaly') {
      console.log(`${at()} [${name}] ! ${body.anomaly.type} -> ${body.remedy.kind}`);
    } else if (body.type === 'browser.opened') {
      console.log(`${at()} [${name}] browser opened`);
    }
  };
  const traced = monitor.router({ complete: parts.complete });
  const browser = monitor.browser(
    parts.browser((id) => {
      sessionId = id;
      monitor.telemetry.annotate({ sessionId: id });
    }),
    { proxies: false },
  );
  const limit = setTimeout(() => abort.abort(new Error('time limit')), 6 * 60_000);
  const go = () =>
    runTask(traceTaskDeps({ task, complete: (req) => traced.complete(model, req), browser, emit, inbox, signal: abort.signal, maxSteps, contextTokens: 200_000 }, monitor.telemetry));
  const outcome = await (under ? monitor.telemetry.underAgent(under, go) : go());
  clearTimeout(limit);
  console.log(`${at()} [${name}] ${outcome.kind} after ${use.steps} steps`);
  return { name, outcome, ...use, seconds: Math.round((Date.now() - begun) / 1000), sessionId };
}

export const jsonIn = (text: string): any => {
  const from = text.indexOf('{');
  const to = text.lastIndexOf('}');
  try {
    return from >= 0 ? JSON.parse(text.slice(from, to + 1)) : undefined;
  } catch {
    return undefined;
  }
};
