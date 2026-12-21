// The tool smith: turns a run that worked into a learned tool. The steps the agent took become the
// tool's code, with each text it typed turned into an input, so the next agent does the same job in
// one call. No coding agent is involved. `admit` is the only way a draft reaches agents: published
// switched off, tested, and switched on as a trial only when all three runs pass.
import type { BrowserProvider, FixId, ToolLibrary, ToolScope, ToolTestRun, ToolVersion, TraceSource } from '../contracts.ts';
import type { SpanRecord } from '../monitor/model.ts';
import { createToolTest } from './toolTest.ts';
import { agentsOf, ANY_JOB, asRun } from './traces.ts';

export type ToolDraft = Parameters<ToolLibrary['publish']>[0];

export type SmithOptions = {
  /** Text the final page shows when the tool did its job (or /pattern/): what the tool test looks for. */
  success: string;
  name?: string;
  description?: string;
  /** Default: the site the run worked on. */
  scope?: ToolScope;
  /** The agent whose steps to use, when several agents of the run used a browser. */
  agent?: string;
  fix?: FixId;
};

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const slug = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
const lit = (value: unknown): string => JSON.stringify(value);

/** The element a step used, from the label the agent records: the tool's first line, `type e2 (textbox "Search"): ok.`, or a bare `textbox "Search"`. */
const ELEMENT_LABEL = /^(?:\w+ e\d+ \((\w+) "(.*)"\)[:.]|(\w+) "(.*)"$)/s;

const HELPERS = `const refOf = async (browser, role, name) => {
  const element = (await browser.observe()).elements.find((e) => e.role === role && e.name === name);
  if (!element) throw new Error('There is no ' + role + ' "' + name + '" on the page.');
  return element.ref;
};
const act = async (browser, action) => {
  const result = await browser.act(action);
  if (!result.ok) throw new Error(result.errorClass + ': ' + result.message);
};`;

type Built = { lines: string[]; inputs: Record<string, { type: 'string'; description: string }>; values: Record<string, unknown>; startUrl?: string };

/** One recorded step as a line of the tool, or null for a step that only looked at the page. */
function lineFor(span: SpanRecord, action: Record<string, unknown>, built: Built): string | null {
  const tool = typeof action.tool === 'string' ? action.tool : span.name;
  if (span.attrs.effect === 'read' || tool === 'snapshot') return null;
  const found = ELEMENT_LABEL.exec(typeof span.attrs.label === 'string' ? span.attrs.label : '');
  const element = found ? [found[0], found[1] ?? found[3] ?? '', found[2] ?? found[4] ?? ''] : null;
  const target = (): string => {
    if (!element) throw new Error(`Step "${tool}" does not say which element it used, so it cannot be repeated.`);
    return `await refOf(browser, ${lit(element[1])}, ${lit(element[2])})`;
  };
  if (tool === 'navigate' && typeof action.url === 'string' && URL.canParse(action.url)) {
    const url = new URL(action.url).href;
    built.startUrl ??= url;
    return `await act(browser, { tool: 'navigate', url: ${lit(url)} });`;
  }
  if (tool === 'click') return `await act(browser, { tool: 'click', ref: ${target()} });`;
  if (tool === 'type' && typeof action.text === 'string') {
    const ref = target();
    const base = slug(element?.[2] ?? '') || 'text';
    let input = base;
    for (let n = 2; input in built.inputs; n++) input = `${base}_${n}`;
    built.inputs[input] = { type: 'string', description: `Text for the ${element?.[1]} "${element?.[2]}".` };
    built.values[input] = action.text;
    return `await act(browser, { tool: 'type', ref: ${ref}, text: String(args[${lit(input)}])${action.submit === true ? ', submit: true' : ''} });`;
  }
  if (tool === 'scroll' && (action.direction === 'up' || action.direction === 'down')) return `await act(browser, { tool: 'scroll', direction: ${lit(action.direction)} });`;
  if (tool === 'wait' && typeof action.seconds === 'number') return `await act(browser, { tool: 'wait', seconds: ${action.seconds} });`;
  if (tool === 'run_js' && typeof action.code === 'string') return `await act(browser, { tool: 'run_js', code: ${lit(action.code)} });`;
  throw new Error(`Step "${tool}" cannot be repeated by a learned tool yet.`);
}

export interface ToolSmith {
  /**
   * A draft tool from the steps of a run that worked: `trace` is what the trace source gives for
   * the task. Rejects when the run did not end well or a step cannot be repeated.
   */
  fromWorkingRun(trace: unknown, opts: SmithOptions): Promise<ToolDraft>;
}

export function createToolSmith(deps: { traces: TraceSource }): ToolSmith {
  return {
    async fromWorkingRun(trace, opts) {
      const run = asRun(trace);
      if (!run) throw new Error('This is not a trace.');
      const drivers = agentsOf(run).filter((a) => a.steps.length > 0 && (opts.agent === undefined || a.task.agent === opts.agent));
      const [agent, ...others] = drivers;
      if (!agent) throw new Error('No agent in this run used a browser.');
      if (others.length > 0) throw new Error(`Several agents in this run used a browser (${drivers.map((a) => a.task.agent).join(', ')}): name one.`);
      if (agent.task.status !== 'ok') throw new Error(`Agent "${agent.task.agent}" ended as ${agent.task.status}: a tool is only learned from a run that worked.`);
      if (!agent.site) throw new Error('The run does not say which site it worked on.');

      const built: Built = { lines: [], inputs: {}, values: {} };
      for (const span of agent.steps) {
        if (span.status !== 'ok') continue;
        const payload = await deps.traces.getPayload(span.spanId);
        const action = isObject(payload) && isObject(payload.input) ? payload.input : {};
        const line = lineFor(span, action, built);
        if (line) built.lines.push(line);
      }
      if (built.lines.length === 0) throw new Error('The run has no step that can be repeated.');

      const required = Object.keys(built.inputs);
      const code = `${HELPERS}
export default {
  check(args) {
    const missing = ${lit(required)}.filter((name) => typeof args[name] !== 'string');
    return missing.length === 0 ? { ok: true } : { ok: false, message: 'Missing text inputs: ' + missing.join(', ') };
  },
  async run(args, ctx) {
    const browser = ctx.browser;
    if (!browser) return { kind: 'error', errorClass: 'no_browser', message: 'This tool needs a browser.' };
    try {
${built.lines.map((line) => `      ${line}`).join('\n')}
      const page = await browser.observe();
      return { kind: 'ok', output: page.title + '\\n' + page.text };
    } catch (err) {
      return { kind: 'error', errorClass: 'step_failed', message: String((err && err.message) || err) };
    }
  },
};
`;
      // A tool name starts with a letter; a site that is an address does not.
      const fromSite = slug(`${agent.site.replace(/^www\./, '')}_${agent.job === ANY_JOB ? agent.task.agent : agent.job}`);
      const name = opts.name ?? (/^[a-z]/.test(fromSite) ? fromSite : `site_${fromSite}`).slice(0, 64);
      return {
        name,
        scope: opts.scope ?? { kind: 'site', host: agent.site },
        description: opts.description ?? `On ${agent.site}: ${run.summary.goal || agent.task.agent}. Learned from a run that took ${agent.steps.length} steps.`,
        inputs: { type: 'object', properties: built.inputs, required },
        code,
        test: { startUrl: built.startUrl ?? `https://${agent.site}/`, inputs: built.values, success: opts.success },
        status: 'draft',
        on: false,
        from: { trace: run.summary.traceId, ...(opts.fix ? { fix: opts.fix } : {}) },
      };
    },
  };
}

export type Admission = { version: ToolVersion; runs: ToolTestRun[]; verdict: 'pass' | 'fail' };

/**
 * Publishes a draft switched off, tests it, and on three passes out of three makes it a trial
 * version agents get. A draft that fails stays in the library as a draft, switched off, with its
 * runs returned to say why.
 */
export async function admit(draft: ToolDraft, deps: { library: ToolLibrary; browser: BrowserProvider; signal?: AbortSignal }): Promise<Admission> {
  const published = await deps.library.publish({ ...draft, status: 'draft', on: false });
  const test = createToolTest({ version: published, browser: deps.browser, signal: deps.signal });
  const runs = await test.run();
  const verdict = test.verdict(runs);
  if (verdict === 'fail') return { version: published, runs, verdict };
  await deps.library.setStatus(published.id, 'trial');
  await deps.library.setOn({ id: published.id }, true);
  return { version: { ...published, status: 'trial', on: true }, runs, verdict };
}
