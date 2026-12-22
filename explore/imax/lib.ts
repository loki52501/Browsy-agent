// What the IMAX runs share: one request given to a Browsy crew (an orchestrator that starts
// subordinates and workers, every worker in its own browser) and recorded as one CATScan trace.
// No personal details, no purchase: nobody answers a question, and a stop for paying or a password is refused.
//
// Spans go to <IMAX_OUT>/monitor. Print the newest run with
//   node scripts/monitor-report.ts last --data <IMAX_OUT>
// or look at it on the Trace screen with
//   node web/scripts/panel.ts <IMAX_OUT>
import { pricesFromConfig } from '../../src/monitor/pricing.ts';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createCrew } from '../../src/agent/crew.ts';
import { createOutcome, DEFAULT_RUBRIC } from '../../src/agent/outcome.ts';
import { notteBrowser } from '../../src/browser/notte.ts';
import type { BrowserProvider, Item, ModelEndpoint, SessionResult } from '../../src/contracts.ts';
import { ChatModel } from '../../src/models/chatModel.ts';
import { OPENAI_PRICE_TABLE } from '../../src/models/prices.ts';
import { createRouter, endpointOf, endpointsFromEnv } from '../../src/models/router.ts';
import { createMonitor } from '../../src/monitor/index.ts';
import type { SpanRecord, TraceSummary } from '../../src/monitor/model.ts';
import type { openRecipeLibrary } from '../../src/recipes/library.ts';
import { useRecipeTool } from '../../src/recipes/tool.ts';
import type { Computers, Owner } from '../../src/computer/computers.ts';
import { coreTools } from '../../src/tools/index.ts';
import { createRegistry } from '../../src/tools/registry.ts';

if (existsSync('.env')) process.loadEnvFile('.env');
export const env = process.env;
export const model = { endpoint: env.IMAX_ENDPOINT ?? 'openai', model: env.IMAX_MODEL ?? 'gpt-5.5' };
export const OUT = env.IMAX_OUT ?? 'explore/imax/out';
mkdirSync(OUT, { recursive: true });
export const stamp = new Date().toISOString().replace(/[:.]/g, '-');
export const started = Date.now();
export const at = () => `${((Date.now() - started) / 1000).toFixed(0)}s`.padStart(5);
export const RULES =
  'Rules for this run: never log in, never type any personal detail, never buy anything. If a page demands a login, a phone number, an email or a payment, stop there and say so in your answer. Nobody is available to answer questions, so do not use ask_user or hand_over.';
const NOBODY = 'Nobody is available. Do not get past this. Finish with what you have and say where you stopped.';

const PRICES = { ...OPENAI_PRICE_TABLE, ...pricesFromConfig(env.MONITOR_PRICES) };
export const monitor = await createMonitor({ env, dataDir: OUT, settings: () => ({ model: `${model.endpoint}:${model.model}` }), prices: () => PRICES });
/** The trace of this run: one per process. */
export const runId = `imax-${stamp}`;

/** What the crew runs on. A scripted run swaps in a scripted endpoint and local Chrome. */
export type Parts = {
  endpoint: () => ModelEndpoint;
  browser: (onSession: (sessionId: string) => void) => BrowserProvider;
};
let parts: Parts = {
  // The endpoint's default context size is a small model's; these runs use a large one.
  endpoint: () => ({ ...endpointOf(createRouter(endpointsFromEnv(env)), model.endpoint), contextTokens: 200_000 }),
  browser: (onSession) => notteBrowser({ apiKey: env.NOTTE_API_KEY ?? '', proxies: false, onSession }),
};
export function useParts(next: Parts): void {
  parts = next;
}

export type AgentRow = { path: string; role: string; outcome: string; seconds: number; turns: number; steps: number; tokens: number; costUsd: number; answer?: string };
export type CrewRun = {
  result: SessionResult;
  wallSeconds: number;
  /** Notte session ids, for the replay videos. */
  browsers: string[];
  agents: AgentRow[];
  /** The run's totals as CATScan has them. */
  summary: TraceSummary | null;
};

const brief = (text: string, chars: number): string => (text.length > chars ? `${text.slice(0, chars - 1)}…` : text).replace(/\s+/g, ' ');

/** One row per agent of the trace, in the order they started, from the spans alone. */
async function agentRows(traceId: string): Promise<AgentRow[]> {
  const store = monitor.store;
  if (!store) return [];
  const spans = await store.listSpans(traceId);
  const byId = new Map(spans.map((span) => [span.spanId, span]));
  const ownerOf = (span: SpanRecord): SpanRecord | undefined => {
    for (let up = span.parentSpanId ? byId.get(span.parentSpanId) : undefined; up; up = up.parentSpanId ? byId.get(up.parentSpanId) : undefined) if (up.kind === 'task') return up;
    return undefined;
  };
  const rows: AgentRow[] = [];
  for (const task of spans.filter((span) => span.kind === 'task').sort((a, b) => a.startedAt - b.startedAt)) {
    const own = spans.filter((span) => ownerOf(span) === task);
    const output = (await store.getPayload(task.spanId))?.output as { answer?: unknown; error?: unknown } | undefined;
    const said = typeof output?.answer === 'string' ? output.answer : typeof output?.error === 'string' ? output.error : undefined;
    rows.push({
      path: task.agent,
      role: String(task.attrs.role ?? ''),
      outcome: String(task.attrs.outcome ?? task.status),
      seconds: Math.round(task.durationMs / 1000),
      turns: own.filter((span) => span.kind === 'turn').length,
      steps: own.filter((span) => span.kind === 'tool').length,
      tokens: own.reduce((sum, span) => sum + (span.tokens ? span.tokens.input + span.tokens.output + span.tokens.cacheRead + span.tokens.cacheWrite : 0), 0),
      costUsd: own.reduce((sum, span) => sum + (span.costUsd ?? 0), 0),
      ...(said === undefined ? {} : { answer: said }),
    });
  }
  return rows;
}

/**
 * Gives `request` to a fresh crew and follows it to its answer, as one trace. `notes` goes into every
 * agent's instructions; `recipes` offers workers use_recipe from that library. Stops the monitor when the run is over, so call it once per process.
 */
export async function runCrew(name: string, request: string, opts: { notes?: string; checked?: boolean; recipes?: ReturnType<typeof openRecipeLibrary>; computer?: { computers: Computers; owner: Owner } } = {}): Promise<CrewRun> {
  const router = monitor.router(createRouter([parts.endpoint()]));
  const chat = new ChatModel({ endpoint: endpointOf(router, parts.endpoint().name), model: model.model });
  const browsers: string[] = [];
  const browser = monitor.browser(
    parts.browser((id) => {
      browsers.push(id);
      monitor.telemetry.annotate({ sessionId: id });
    }),
    { proxies: false },
  );
  const crew = createCrew({
    // With a recipe library, a worker on a site is offered use_recipe listing that site's recipes, as in the service.
    tools: createRegistry(coreTools({ filesDir: join(OUT, 'files'), computer: opts.computer !== undefined, telemetry: monitor.telemetry }), {
      ...(opts.recipes ? { recipeTool: (sites: string[]) => useRecipeTool(sites.flatMap((site) => opts.recipes!.recipesFor(site)), { record: (id, passed) => opts.recipes!.record(id, passed), telemetry: monitor.telemetry }) } : {}),
    }),
    model: chat,
    telemetry: monitor.telemetry,
    ...(opts.checked ? { outcome: createOutcome({ rubric: DEFAULT_RUBRIC, model: chat }) } : {}),
    ...(opts.notes ? { notes: opts.notes } : {}),
  });
  // With a computer, workers get save_page and run_script on the owner's smol machine, as in the service.
  const machine = opts.computer?.computers.forRequest(opts.computer.owner);
  try {
    const session = await monitor.telemetry.inTrace(runId, async () => crew.start(request, { browser, slug: name, ...(machine ? { computer: machine.access } : {}) }));
    const paths = new Map<string, string>([[session.id, session.path]]);
    const calls = new Map<string, Extract<Item, { kind: 'tool_call' }>>();
    for await (const event of session.events()) {
      const who = paths.get(event.session) ?? '';
      if (event.type === 'child') {
        paths.set(event.child, event.path);
        console.log(`${at()} ${event.path} started`);
      } else if (event.type === 'waiting') {
        // Nobody is at the keyboard: a question gets one fixed answer, and a stop for paying or a password is a no.
        console.log(`${at()} ${who} ? ${event.action.reason}: ${brief(event.action.question, 120)}`);
        if (event.action.reason === 'question') session.answer(event.action.id, NOBODY);
        else session.reject(event.action.id, NOBODY);
      } else if (event.type === 'warning') {
        console.log(`${at()} ${who} ! ${brief(event.note, 120)}`);
      } else if (event.type === 'ended') {
        console.log(`${at()} ${who} ${event.result.kind}${event.result.kind === 'failed' ? `: ${brief(event.result.error, 200)}` : ''}`);
      } else if (event.type === 'item' && event.item.kind === 'tool_call') {
        calls.set(`${event.session}:${event.item.id}`, event.item);
      } else if (event.type === 'item' && event.item.kind === 'tool_result') {
        const call = calls.get(`${event.session}:${event.item.callId}`);
        const { result } = event.item;
        const said = result.kind === 'ok' ? result.output : result.kind === 'error' ? `FAIL ${result.errorClass}: ${result.message}` : result.kind;
        if (call && call.name !== 'team') console.log(`${at()} ${who} ${call.name} -> ${brief(said.split('\n', 1)[0] ?? '', 110)}`);
      }
    }
    const result = await session.result();
    await monitor.flush();
    return { result, wallSeconds: Math.round((Date.now() - started) / 1000), browsers, agents: await agentRows(runId), summary: (await monitor.store?.getSummary(runId)) ?? null };
  } finally {
    await machine?.close().catch(() => undefined);
    await monitor.stop();
  }
}
