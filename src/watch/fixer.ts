// The fixer: an agent started once per flag. It is handed the whole run as text, decides whether
// the cause is the site (a note for the next agent), a way through a job worth saving (a recipe) or
// our own code (a bug report), and that becomes a proposed Fix. One rule is not left to the agent: a
// recipe is never proposed for a run in which the core itself failed.
import { randomUUID } from 'node:crypto';
import type { Agent, Fix, FixId, FixKind, Flag, SessionResult, TraceSource } from '../contracts.ts';
import type { SpanRecord } from '../monitor/model.ts';
import { agentsOf, asRun, type Run } from './traces.ts';

export type Evidence = {
  flag: Flag;
  /** Null when nothing was recorded for the flag's task. */
  run: Run | null;
  /** Failed spans that are our own doing, not the site's. */
  coreFailures: SpanRecord[];
  /** The run as the fixer agent reads it. */
  text: string;
};

/** For a recipe, `recipe` names it and gives the text its final page shows when it did its job. */
export type Diagnosis = { kind: FixKind; what: string; change: string; recipe?: { name: string; success: string } };

export interface Fixer {
  /** Reads the flag's run and the payloads of its evidence spans. */
  collect(flag: Flag): Promise<Evidence>;
  /** Starts the fixer agent on the evidence and reads its decision. Rejects when it gives none. */
  diagnose(evidence: Evidence): Promise<Diagnosis>;
  propose(flag: Flag): Promise<Fix>;
}

/** Why a flag got no fix: the agent stopped giving signs of life, ended without an answer, or answered something else. */
export class FixerFailed extends Error {
  readonly reason: 'stuck' | 'no_answer' | 'bad_answer';
  constructor(reason: FixerFailed['reason'], message: string) {
    super(message);
    this.reason = reason;
  }
}

export const FIXER_INSTRUCTIONS = `You are Browsy's fixer. A monitor flagged a browser task that wasted steps or failed. You are given the flag and the whole run: every agent, each step it took, what the step did to the page, and the input and result of the steps the flag points at.

Find the one cause, then choose one kind of fix:
- site_note: the site behaves in a way the next agent only needs to be told. "change" is the note, one or two sentences an agent can act on.
- recipe: the agent found the way through a job this site always needs only after wasted steps, and the steps that worked can be saved and replayed. "change" names the recipe, its inputs and the steps it takes.
- bug_report: Browsy's own code is at fault. A core tool failed, lied about what it did, or lacks something every site needs. "change" is the report: what failed, where, and what the core should do instead.

A recipe replays only these steps: navigate, click, type, choose from a list, scroll, key presses, save_page and run_script, with reads and waits between them. It cannot replay run_js, save_responses, captcha, log_in or pay. If the way that worked needed any of those, choose site_note and write the way as a few steps the next agent can follow (which page, which button, which address the data comes from).

Prefer site_note when telling the next agent is enough. The flags you are given may be several from one task: find the one lesson behind them.

A recipe must never cover for a gap in the core. If a better core tool would have handled this on any site, set "coreGap" to true and choose bug_report.

For a recipe, also give "recipe": its name in lower case with underscores, and "success", a short text the page shows once the recipe has done its job.

Answer with one JSON object and nothing else:
{"kind": "site_note" | "recipe" | "bug_report", "what": "what went wrong, in plain words", "change": "the fix", "coreGap": true | false, "recipe": "name", "success": "text"}`;

/** The fixer agent's output shape, for its AgentSpec. */
export const FIXER_OUTPUT: Record<string, unknown> = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: ['site_note', 'recipe', 'bug_report'] },
    what: { type: 'string' },
    change: { type: 'string' },
    coreGap: { type: 'boolean' },
    recipe: { type: 'string' },
    success: { type: 'string' },
  },
  required: ['kind', 'what', 'change', 'coreGap'],
  additionalProperties: false,
};

const FIX_KINDS: readonly FixKind[] = ['site_note', 'recipe', 'bug_report'];
/** Error classes of a browser step that failed in our code, whatever the page was. */
const CORE_ERRORS: ReadonlySet<string> = new Set(['js_error', 'disconnected', 'internal']);
/** Silence after which a fixer counts as stuck. Any event from its session starts the wait again, so this is no limit on how long it works. */
const STUCK_MS = 10 * 60_000;

const failed = (span: SpanRecord): boolean => span.status === 'error' || span.status === 'timeout';

/** A browser engine, a model call or a channel failing is never the site's doing; nor is a step that died in our own page code. */
function coreFailuresOf(run: Run): SpanRecord[] {
  return run.spans.filter((span) => {
    if (!failed(span)) return false;
    // An engine act is the browser half of a tool step: a stale ref there is the agent's mistake, as it is on the step.
    if (span.kind === 'engine' && span.name === 'act') return span.attrs.action !== 'run_js' && CORE_ERRORS.has(span.error ?? '');
    if (span.kind === 'engine' || span.kind === 'llm' || span.kind === 'channel.in' || span.kind === 'channel.out') return true;
    return span.kind === 'tool' && span.name !== 'run_js' && CORE_ERRORS.has(String(span.attrs.errorClass ?? ''));
  });
}

const lineOf = (span: SpanRecord): string =>
  `${span.name}${typeof span.attrs.label === 'string' ? ` ${span.attrs.label}` : ''}${failed(span) ? ` FAILED ${span.error ?? span.status}` : typeof span.attrs.effect === 'string' ? `, page: ${span.attrs.effect}` : ''}`;

function describe(flag: Flag, run: Run | null, coreFailures: SpanRecord[], payloads: Map<string, unknown>): string {
  const lines = [`Flag: ${flag.kind}, severity ${flag.severity}${flag.site ? `, on ${flag.site}` : ''}, task ${flag.task}.`];
  if (!run) return [...lines, 'Nothing was recorded for this task.'].join('\n');
  const { summary } = run;
  lines.push(`Request: ${summary.goal}`, `Ended as ${summary.status}: ${summary.toolCalls} steps, ${summary.llmCalls} model calls, ${Math.round(summary.wallMs / 1000)} s.`);
  const evidence = new Set(flag.evidence);
  for (const agent of agentsOf(run)) {
    lines.push('', `Agent "${agent.task.agent}"${agent.site ? ` on ${agent.site}` : ''}, ended as ${agent.task.status}${agent.task.error ? ` (${agent.task.error})` : ''}:`);
    agent.steps.forEach((step, i) => lines.push(`  ${i + 1}. ${lineOf(step)}${evidence.has(step.spanId) ? '  <- flagged' : ''}`));
  }
  if (payloads.size > 0) {
    lines.push('', 'The flagged steps, input and result:');
    for (const [spanId, payload] of payloads) lines.push(`  ${spanId}: ${JSON.stringify(payload)}`);
  }
  if (coreFailures.length > 0) {
    lines.push('', "Failures in Browsy's own code during this run:");
    for (const span of coreFailures) lines.push(`  ${span.kind} ${lineOf(span)}`);
  }
  return lines.join('\n');
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The agent's decision, from its structured output or the JSON object in its answer. */
function decisionOf(result: SessionResult): Diagnosis & { coreGap: boolean } {
  if (result.kind !== 'done') {
    throw new FixerFailed('no_answer', `The fixer ended without an answer (${result.kind}${result.kind === 'failed' ? `: ${result.error}` : ''}).`);
  }
  let raw: unknown = result.data;
  if (!isObject(raw)) {
    const json = /\{[\s\S]*\}/.exec(result.answer)?.[0];
    try {
      raw = json ? JSON.parse(json) : undefined;
    } catch {
      raw = undefined;
    }
  }
  if (!isObject(raw) || !FIX_KINDS.includes(raw.kind as FixKind) || typeof raw.what !== 'string' || !raw.what.trim() || typeof raw.change !== 'string' || !raw.change.trim()) {
    throw new FixerFailed('bad_answer', `The fixer's answer is not a diagnosis: ${result.answer.slice(0, 200)}`);
  }
  const recipe = raw.kind === 'recipe' && typeof raw.recipe === 'string' && raw.recipe.trim() && typeof raw.success === 'string' && raw.success.trim() ? { name: raw.recipe.trim(), success: raw.success.trim() } : undefined;
  return { kind: raw.kind as FixKind, what: raw.what.trim(), change: raw.change.trim(), coreGap: raw.coreGap === true, ...(recipe ? { recipe } : {}) };
}

export function createFixer(deps: { agent: Agent; traces: TraceSource; stuckMs?: number }): Fixer {
  const stuckMs = deps.stuckMs ?? STUCK_MS;

  async function collect(flag: Flag): Promise<Evidence> {
    const run = asRun(await deps.traces.getTrace(flag.task));
    const payloads = new Map<string, unknown>();
    for (const spanId of flag.evidence) {
      const payload = await deps.traces.getPayload(spanId);
      if (isObject(payload)) payloads.set(spanId, { input: payload.input, output: payload.output });
    }
    const coreFailures = run ? coreFailuresOf(run) : [];
    return { flag, run, coreFailures, text: describe(flag, run, coreFailures, payloads) };
  }

  async function diagnose(evidence: Evidence): Promise<Diagnosis> {
    const session = deps.agent.start(evidence.text, { slug: `fix-${evidence.flag.id}` });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let over = false;
    const stuck = new Promise<never>((_, reject) => {
      const arm = (): void => {
        clearTimeout(timer);
        if (over) return;
        timer = setTimeout(() => {
          session.cancel();
          reject(new FixerFailed('stuck', `The fixer gave no sign of life for ${Math.round(stuckMs / 1000)} s and was stopped.`));
        }, stuckMs);
      };
      arm();
      void (async () => {
        for await (const _event of session.events()) arm();
      })().catch(() => undefined);
    });
    try {
      const decision = decisionOf(await Promise.race([session.result(), stuck]));
      const core = evidence.coreFailures.map((span) => `${span.kind} ${lineOf(span)}`);
      if (decision.kind !== 'recipe' || (!decision.coreGap && core.length === 0)) {
        return { kind: decision.kind, what: decision.what, change: decision.change, ...(decision.recipe ? { recipe: decision.recipe } : {}) };
      }
      return {
        kind: 'bug_report',
        what: decision.what,
        change: `Fix the core before any recipe is saved for this${core.length > 0 ? `. It failed in this run: ${core.join('; ')}` : ''}. The recipe the fixer had in mind: ${decision.change}`,
      };
    } finally {
      over = true;
      clearTimeout(timer);
    }
  }

  return {
    collect,
    diagnose,
    async propose(flag) {
      const { kind, what, change } = await diagnose(await collect(flag));
      return { id: `fix-${randomUUID()}` as FixId, flag: flag.id, kind, what, change, status: 'proposed' };
    },
  };
}
