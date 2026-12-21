// Prints one CATScan trace as a tree with its totals: time per layer, tokens, cached tokens and cost,
// then a line per agent. When the trace is a Browsy task, its totals are checked against the event log.
// Read-only. Ported from the CATS app's monitor-report.ts.
//
//   node scripts/monitor-report.ts <trace id | last> [--data <data folder>]
//
// The data folder defaults to BROWSY_DATA_DIR or "data"; spans are in <data>/monitor. With DATABASE_URL
// set, they are read from Postgres instead.
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Event } from '../src/contracts.ts';
import type { SpanRecord, TraceSummary } from '../src/monitor/model.ts';
import { createFileTelemetry } from '../src/monitor/store/file.ts';
import type { TelemetryStore } from '../src/monitor/store/TelemetryStore.ts';
import { reattachOrphans, summarize } from '../src/monitor/summary.ts';

export function fmtMs(ms: number | null): string {
  if (ms === null) return '-';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  return `${m}m ${Math.round((ms % 60_000) / 1000)}s`;
}

function fmtUsd(usd: number | null): string {
  if (usd === null) return 'unpriced';
  return usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(3)}`;
}

function fmtTok(n: number): string {
  return n >= 10_000 ? `${(n / 1000).toFixed(0)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

function pct(part: number, whole: number): string {
  return whole > 0 ? `${Math.round((part / whole) * 100)}%` : '0%';
}

const cut = (text: string, n: number): string => (text.length > n ? `${text.slice(0, n - 1)}…` : text);

function spanDetail(s: SpanRecord): string {
  const parts: string[] = [];
  const a = s.attrs;
  if (s.kind === 'task') parts.push(`[${String(a.role ?? 'agent')}]`);
  if (s.kind === 'llm') {
    if (s.model) parts.push(s.model);
    if (s.tokens) parts.push(`in ${fmtTok(s.tokens.input)} cached ${fmtTok(s.tokens.cacheRead)} out ${fmtTok(s.tokens.output)}`, fmtUsd(s.costUsd));
    if (s.phase === 'after_answer') parts.push('after answer');
  }
  if (s.kind === 'tool') {
    if (typeof a.label === 'string') parts.push(cut(a.label, 40));
    if (typeof a.effect === 'string') parts.push(a.effect);
  }
  if (s.kind === 'engine' && s.name === 'open') {
    parts.push(String(a.provider ?? ''));
    if (typeof a.sessionId === 'string') parts.push(`session ${a.sessionId}`);
    if (a.proxies !== undefined) parts.push(`proxies ${a.proxies ? 'on' : 'off'}`);
  }
  if (s.kind === 'anomaly') parts.push(`! ${String(a.severity)} -> ${String(a.remedy)}`);
  if (s.site && s.kind !== 'llm') parts.push(s.site);
  if (s.kind === 'channel.in' && a.routing !== undefined) parts.push(`routing ${String(a.routing)}`);
  if (s.kind === 'task' && a.outcome !== undefined) parts.push(String(a.outcome));
  if (a.reattached) parts.push('(parent lost in a restart)');
  if (s.status !== 'ok') parts.push(`[${s.status}${s.error ? `: ${cut(s.error, 60)}` : ''}]`);
  return parts.filter(Boolean).join('  ');
}

function renderTree(spans: SpanRecord[], t0: number): string[] {
  const children = new Map<string | null, SpanRecord[]>();
  for (const s of spans) children.set(s.parentSpanId, [...(children.get(s.parentSpanId) ?? []), s]);
  // Siblings in start order; on the same millisecond the one that ended first ran first.
  for (const list of children.values()) list.sort((a, b) => a.startedAt - b.startedAt || a.durationMs - b.durationMs);
  const lines: string[] = [];
  const walk = (s: SpanRecord, depth: number) => {
    const at = `${((s.startedAt - t0) / 1000).toFixed(1)}s`.padStart(7);
    const label = `${'  '.repeat(depth)}${s.kind} ${cut(s.name, 34)}`;
    lines.push(`${at}  ${label.padEnd(48)} ${fmtMs(s.durationMs).padStart(7)}  ${spanDetail(s)}`.trimEnd());
    for (const c of children.get(s.spanId) ?? []) walk(c, depth + 1);
  };
  for (const root of children.get(null) ?? []) walk(root, 0);
  return lines;
}

/** One line per agent: its own turns, model calls, tokens and cost (its sub-agents' are on their own lines). */
function renderAgents(spans: SpanRecord[]): string[] {
  const byId = new Map(spans.map((s) => [s.spanId, s]));
  const agentOf = (s: SpanRecord): SpanRecord | undefined => {
    for (let at: SpanRecord | undefined = s; at; at = at.parentSpanId ? byId.get(at.parentSpanId) : undefined) if (at.kind === 'task') return at;
    return undefined;
  };
  const agents = spans.filter((s) => s.kind === 'task').sort((a, b) => a.startedAt - b.startedAt);
  return agents.map((agent) => {
    const own = spans.filter((s) => s !== agent && agentOf(s) === agent);
    const llm = own.filter((s) => s.kind === 'llm');
    const sum = (f: (s: SpanRecord) => number) => llm.reduce((n, s) => n + f(s), 0);
    const priced = llm.every((s) => s.costUsd !== null);
    const level = Number(agent.attrs.level ?? 1);
    return `  ${'  '.repeat(Math.max(0, level - 1))}${String(agent.attrs.role ?? 'agent').padEnd(12)} ${cut(agent.name, 28).padEnd(28)} ${fmtMs(agent.durationMs).padStart(7)}  ${own.filter((s) => s.kind === 'turn').length} turns  ${llm.length} model calls  ${own.filter((s) => s.kind === 'tool').length} actions  in ${fmtTok(sum((s) => s.tokens?.input ?? 0))} cached ${fmtTok(sum((s) => s.tokens?.cacheRead ?? 0))} out ${fmtTok(sum((s) => s.tokens?.output ?? 0))}  ${llm.length === 0 ? '' : priced ? fmtUsd(sum((s) => s.costUsd ?? 0)) : `${fmtUsd(sum((s) => s.costUsd ?? 0))} + unpriced`}`.trimEnd();
  });
}

/** The trace's totals set against the task's own events: model turns and their tokens, browser actions. */
function renderCheck(spans: SpanRecord[], events: Event[]): string[] {
  const verdict = (ok: boolean) => (ok ? 'match' : 'DIFFER');
  const root = spans.find((s) => s.kind === 'task' && s.parentSpanId === null);
  const lead = spans.filter((s) => s.kind === 'llm' && s.agent === root?.agent && (s.name === 'loop' || s.name === 'loop.final') && s.status === 'ok');
  const models = events.filter((e): e is Extract<Event, { type: 'step.model' }> => e.type === 'step.model');
  const actions = events.filter((e) => e.type === 'step.action');
  const tools = spans.filter((s) => s.kind === 'tool' && s.agent === root?.agent && typeof s.attrs.effect === 'string');
  const inputRows = models.reduce((n, e) => n + e.usage.input, 0);
  const inputSpans = lead.reduce((n, s) => n + (s.tokens ? s.tokens.input + s.tokens.cacheRead : 0), 0);
  const outputRows = models.reduce((n, e) => n + e.usage.output, 0);
  const outputSpans = lead.reduce((n, s) => n + (s.tokens?.output ?? 0), 0);
  return [
    `  model turns: ${models.length} step.model events, ${lead.length} spans: ${verdict(models.length === lead.length)}`,
    `    input tokens (cached included): events ${inputRows}, spans ${inputSpans}: ${verdict(inputRows === inputSpans)}`,
    `    output tokens: events ${outputRows}, spans ${outputSpans}: ${verdict(outputRows === outputSpans)}`,
    `  browser actions: ${actions.length} step.action events, ${tools.length} tool spans: ${verdict(actions.length === tools.length)}`,
  ];
}

function header(s: TraceSummary): string[] {
  const l = s.layerMs;
  const share = (n: number) => pct(n, s.workMs);
  return [
    `Trace ${s.traceId}  "${cut(s.goal, 80)}"`,
    `  ${s.channel ?? '-'}  ${s.status}  code ${s.codeVersion || '-'}  settings ${s.settingsHash || '-'}  started ${new Date(s.startedAt).toISOString()}`,
    `  wall ${fmtMs(s.wallMs)}  work ${fmtMs(s.workMs)}  queue ${fmtMs(s.queueMs)}  first update ${fmtMs(s.firstUpdateMs)}  answer ${fmtMs(s.answerMs)}  waiting for the person ${fmtMs(s.ownerWaitMs)}`,
    `  Channel ${share(l.channel)} (${fmtMs(l.channel)})  AI ${share(l.ai)} (${fmtMs(l.ai)})  Tools ${share(l.tools)} (${fmtMs(l.tools)})  Store ${share(l.store)} (${fmtMs(l.store)})  Owner ${share(l.owner)}  Runner ${share(l.runner)}`,
    `  ${s.agents} agents  ${s.turns} turns  ${s.llmCalls} model calls  ${s.toolCalls} actions (${s.toolErrors} errors)  ${s.scripts} code actions  ${s.anomalies} anomalies  ${s.waits} waits`,
    `  tokens in ${fmtTok(s.tokens.input)}  cached ${fmtTok(s.tokens.cacheRead)}  out ${fmtTok(s.tokens.output)}  cost ${fmtUsd(s.costUsd)}${s.afterAnswerCostUsd > 0 ? ` (+${fmtUsd(s.afterAnswerCostUsd)} after the answer)` : ''}`,
  ];
}

async function resolveTarget(store: TelemetryStore, target: string, now: number): Promise<string> {
  if (target !== 'last') return target;
  const last = (await store.listSummaries({ from: 0, to: now + 1, limit: 1 })).items[0];
  if (!last) throw new Error('No trace has been summarized yet; give a trace id.');
  return last.traceId;
}

/** The report for one trace. `events` are the task's events from the event log, when it has them. */
export async function buildReport(store: TelemetryStore, target: string, opts: { events?: (traceId: string) => Event[]; now?: number } = {}): Promise<string> {
  const now = opts.now ?? Date.now();
  const traceId = await resolveTarget(store, target, now);
  const spans = reattachOrphans(await store.listSpans(traceId));
  if (spans.length === 0) throw new Error(`No spans for ${traceId}.`);
  const lines: string[] = [];
  let summary = await store.getSummary(traceId);
  if (!summary) {
    summary = summarize({ traceId, spans, task: null, now });
    lines.push('(no stored summary yet: totals computed now)');
  }
  lines.push(...header(summary), '');
  lines.push(...renderTree(spans, Math.min(summary.startedAt, ...spans.map((s) => s.startedAt))), '');
  lines.push('Agents:', ...renderAgents(spans));
  const events = opts.events?.(traceId) ?? [];
  // Only a task run by the first agent loop logged its model turns and actions as events to check against.
  if (events.some((e) => e.type === 'step.model')) lines.push('', 'Checked against the event log:', ...renderCheck(spans, events));
  return lines.join('\n');
}

/** The task's events, read from the log without opening it as a store (which may repair it while the service writes). */
function eventsOf(file: string, taskId: string): Event[] {
  if (!existsSync(file)) return [];
  const out: Event[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.includes(taskId)) continue;
    try {
      const event = JSON.parse(line) as Event;
      if ('taskId' in event && event.taskId === taskId) out.push(event);
    } catch {
      // A line being written right now.
    }
  }
  return out;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const dataAt = args.indexOf('--data');
  const dataDir = dataAt >= 0 ? args[dataAt + 1] : undefined;
  const target = args.find((a, i) => !a.startsWith('--') && i !== dataAt + 1);
  if (!target || (dataAt >= 0 && !dataDir)) {
    console.error('Usage: node scripts/monitor-report.ts <trace id | last> [--data <data folder>]');
    process.exitCode = 1;
    return;
  }
  if (existsSync('.env')) process.loadEnvFile('.env');
  const dir = resolve(dataDir ?? process.env.BROWSY_DATA_DIR ?? 'data');
  const databaseUrl = process.env.DATABASE_URL?.trim();
  const store = databaseUrl ? await (await import('../src/monitor/store/pg.ts')).createPgTelemetry(databaseUrl) : createFileTelemetry(join(dir, 'monitor'));
  try {
    console.log(await buildReport(store, target, { events: (traceId) => eventsOf(join(dir, 'events.jsonl'), traceId) }));
  } finally {
    await store.close();
  }
}

const isDirectEntry = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isDirectEntry) {
  main().catch((err: unknown) => {
    console.error(`monitor-report failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
