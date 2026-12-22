// The tool smith: turns a run that worked into a draft recipe. The steps the agent took become the
// recipe's steps, as data, with each text it typed turned into an input, so the next agent does the
// same job in one use_recipe call. Steps that did nothing, and presses a later press repeated to
// better effect, are left out. After each step that is meant to change the page it adds a
// wait_for, so a step that did nothing stops the replay instead of passing silently. No coding agent
// is involved, and nothing is written as code.
import type { FixId, Step, StepTarget, TraceSource } from '../contracts.ts';
import type { SpanRecord } from '../monitor/model.ts';
import type { RecipeDraft } from '../recipes/parse.ts';
import { agentsOf, ANY_JOB, asRun } from './traces.ts';

export type SmithOptions = {
  /** Text the final page shows when the recipe did its job (or /pattern/): what the recipe test looks for. */
  success: string;
  name?: string;
  description?: string;
  /** What went wrong without the recipe, in plain words. */
  problem?: string;
  /** The agent whose steps to use, when several agents of the run used a browser. */
  agent?: string;
  fix?: FixId;
};

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const slug = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');

/** The element a step used, from the label the agent records: the tool's first line, `type e2 (textbox "Search"): ok.`, or a bare `textbox "Search"`. */
const ELEMENT_LABEL = /^(?:\w+ e\d+ \((\w+) "(.*)"\)[:.]|(\w+) "(.*)"$)/s;

/** Tools that only look at the page. On a page that keeps moving their effect records as changed, so the name decides. */
const READS = new Set(['snapshot', 'find', 'read_page', 'read_text', 'screenshot', 'zoom', 'wait']);

/** Steps that act on the page, so a wait for their effect follows them. type counts only with submit. */
const changesPage = (step: Step): boolean => step.kind === 'go_to' || step.kind === 'click' || step.kind === 'choose' || (step.kind === 'type' && step.submit === true);
const targetOf = (step: Step | undefined): StepTarget | undefined => (step && 'target' in step ? step.target : undefined);

type Built = { steps: Step[]; inputs: Map<string, { description: string; value: string }>; startUrl?: string; lastTyped?: { target: StepTarget; input: string; text: string } };

function inputFor(built: Built, base: string, description: string, value: string): string {
  let name = /^[a-z]/.test(base) ? base : `text_${base}`.replace(/_+$/, '') || 'text';
  for (let n = 2; built.inputs.has(name); n++) name = `${base || 'text'}_${n}`;
  built.inputs.set(name, { description, value });
  return name;
}

/** One recorded step as a recipe step, or null for a step that only looked at the page or waited. */
function stepFor(span: SpanRecord, action: Record<string, unknown>, built: Built): Step | null {
  const tool = typeof action.tool === 'string' ? action.tool : span.name;
  if (span.attrs.effect === 'read' || READS.has(tool)) return null;
  const found = ELEMENT_LABEL.exec(typeof span.attrs.label === 'string' ? span.attrs.label : '');
  const element = found ? { role: found[1] ?? found[3] ?? '', name: found[2] ?? found[4] ?? '' } : null;
  const target = (): StepTarget => {
    if (!element) throw new Error(`Step "${tool}" does not say which element it used, so it cannot be repeated.`);
    return { role: element.role, name: { text: element.name } };
  };
  if (tool === 'navigate' && typeof action.url === 'string' && /^https?:\/\//i.test(action.url) && URL.canParse(action.url)) {
    const url = new URL(action.url).href;
    built.startUrl ??= url;
    return { kind: 'go_to', url: { text: url } };
  }
  if (tool === 'click') {
    // A click on an option that holds what was just typed is a choice from the list the typing opened.
    const typed = built.lastTyped;
    built.lastTyped = undefined;
    if (typed && element && element.name.toLowerCase().includes(typed.text.toLowerCase())) return { kind: 'choose', target: typed.target, value: { input: typed.input } };
    return { kind: 'click', target: target() };
  }
  if (tool === 'type' && typeof action.text === 'string') {
    const at = target();
    const input = inputFor(built, slug(element?.name ?? ''), `Text for the ${element?.role} "${element?.name}".`, action.text);
    built.lastTyped = action.submit === true || action.text.trim() === '' ? undefined : { target: at, input, text: action.text.trim() };
    return { kind: 'type', target: at, value: { input }, ...(action.submit === true ? { submit: true } : {}) };
  }
  if (tool === 'form_input' && (typeof action.value === 'string' || typeof action.value === 'number')) {
    const at = target();
    const input = inputFor(built, slug(element?.name ?? ''), `The option for the ${element?.role} "${element?.name}".`, String(action.value));
    return { kind: 'choose', target: at, value: { input } };
  }
  if (tool === 'scroll' && (action.direction === 'up' || action.direction === 'down')) return { kind: 'scroll', direction: action.direction };
  // The computer's steps: the saved page by the name it was saved under, and the whole script from the span's payload.
  if (tool === 'save_page' && typeof action.name === 'string') {
    const name = action.name.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'page';
    return { kind: 'save_file', path: `pages/${name}.html` };
  }
  if (tool === 'run_script' && typeof action.script === 'string') {
    const language = action.language === 'node' || action.language === 'sh' ? action.language : 'python';
    return { kind: 'run_script', script: action.script, ...(language === 'python' ? {} : { language }) };
  }
  throw new Error(`Step "${tool}" cannot be repeated by a recipe.`);
}

/**
 * Drops the wasted presses: a click that a later click on the same target repeats, when the later
 * one opened a page and this one did not (Search pressed before the form was ready). A click that
 * is meant to repeat, such as a counter, never navigates, so both stay.
 */
function withoutWasted(steps: Step[], effects: string[]): Step[] {
  const same = (a: Step, b: Step): boolean => a.kind === 'click' && b.kind === 'click' && JSON.stringify(a.target) === JSON.stringify(b.target);
  return steps.filter((step, index) => {
    if (step.kind !== 'click' || effects[index] === 'navigated') return true;
    return !steps.some((later, at) => at > index && same(step, later) && effects[at] === 'navigated');
  });
}

/**
 * A wait after each step that changes the page: for the next step's target, or after the last such
 * step for the success text when the text holds no input's value. With neither, the wait only needs
 * the page to have changed.
 */
function withWaits(steps: Step[], success: string, values: string[]): Step[] {
  const out: Step[] = [];
  const lastActing = steps.findLastIndex(changesPage);
  for (const [index, step] of steps.entries()) {
    out.push(step);
    if (!changesPage(step)) continue;
    const next = targetOf(steps[index + 1]);
    const plainSuccess = !/^\/.+\/[a-z]*$/s.test(success) && !values.some((value) => value !== '' && success.includes(value));
    if (next) out.push({ kind: 'wait_for', target: next });
    else if (index === lastActing && plainSuccess) out.push({ kind: 'wait_for', text: { text: success } });
    else out.push({ kind: 'wait_for' });
  }
  return out;
}

export interface ToolSmith {
  /**
   * A draft recipe from the steps of a run that worked: `trace` is what the trace source gives for
   * the task. Rejects when the run did not end well or a step cannot be repeated.
   */
  fromWorkingRun(trace: unknown, opts: SmithOptions): Promise<RecipeDraft>;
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
      if (agent.task.status !== 'ok') throw new Error(`Agent "${agent.task.agent}" ended as ${agent.task.status}: a recipe is only learned from a run that worked.`);
      if (!agent.site) throw new Error('The run does not say which site it worked on.');

      const built: Built = { steps: [], inputs: new Map() };
      const effects: string[] = [];
      for (const span of agent.steps) {
        if (span.status !== 'ok' || span.attrs.effect === 'none') continue;
        const payload = await deps.traces.getPayload(span.spanId);
        const action = isObject(payload) && isObject(payload.input) ? payload.input : {};
        const step = stepFor(span, action, built);
        if (step) {
          built.steps.push(step);
          effects.push(String(span.attrs.effect ?? ''));
        }
      }
      built.steps = withoutWasted(built.steps, effects);
      if (built.steps.length === 0) throw new Error('The run has no step that can be repeated.');

      // A recipe name starts with a letter; a site that is an address does not.
      const fromSite = slug(`${agent.site.replace(/^www\./, '')}_${agent.job === ANY_JOB ? agent.task.agent : agent.job}`);
      const name = opts.name ?? (/^[a-z]/.test(fromSite) ? fromSite : `site_${fromSite}`).slice(0, 64);
      const values = [...built.inputs.values()].map((input) => input.value);
      return {
        name,
        scope: { kind: 'site', host: agent.site },
        problem: opts.problem ?? `The agent took ${agent.steps.length} steps.`,
        description: opts.description ?? `On ${agent.site}: ${run.summary.goal || agent.task.agent}.`,
        inputs: [...built.inputs].map(([input, { description }]) => ({ name: input, description, required: true })),
        steps: withWaits(built.steps, opts.success, values),
        test: { startUrl: built.startUrl ?? `https://${agent.site}/`, inputs: Object.fromEntries([...built.inputs].map(([input, { value }]) => [input, value])), success: opts.success },
        status: 'draft',
        on: false,
        from: { trace: run.summary.traceId, ...(opts.fix ? { fix: opts.fix } : {}) },
      };
    },
  };
}
