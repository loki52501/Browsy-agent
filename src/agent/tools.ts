import type { Action, ActResult, Observation, ToolSpec } from '../contracts.ts';

const text = (value: unknown): string => (typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value));
const object = (properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> => ({ type: 'object', properties, required });
const string = (description: string) => ({ type: 'string', description });

export type ToolEntry =
  | { kind: 'browser'; spec: ToolSpec; mutating: boolean; toAction: (args: Record<string, unknown>) => Action }
  | { kind: 'ask_user'; spec: ToolSpec }
  | { kind: 'done'; spec: ToolSpec };

const browser = (
  name: Action['tool'],
  description: string,
  schema: Record<string, unknown>,
  mutating: boolean,
  toAction: (args: Record<string, unknown>) => Action,
): [string, ToolEntry] => [name, { kind: 'browser', spec: { name, description, schema }, mutating, toAction }];

/** Every tool the model is offered, by name. Browser tools say how their arguments become an Action. */
export const TOOLS: Record<string, ToolEntry> = Object.fromEntries([
  browser('navigate', 'Open a web address.', object({ url: string('The full address, for example https://example.com/page.') }, ['url']), true, (a) => ({
    tool: 'navigate',
    url: text(a.url),
  })),
  browser('click', 'Click an element of the latest page.', object({ ref: string('The element ref, for example e12.') }, ['ref']), true, (a) => ({
    tool: 'click',
    ref: text(a.ref),
  })),
  browser(
    'type',
    'Replace the text in a field, or pick an option of a select by its text. Set submit to press Enter afterwards.',
    object({ ref: string('The field ref, for example e12.'), text: string('The text to put in the field.'), submit: { type: 'boolean' } }, ['ref', 'text']),
    true,
    (a) => ({ tool: 'type', ref: text(a.ref), text: text(a.text), ...(a.submit === true ? { submit: true } : {}) }),
  ),
  browser('scroll', 'Scroll the page by most of a screen.', object({ direction: { type: 'string', enum: ['up', 'down'] } }, ['direction']), true, (a) => ({
    tool: 'scroll',
    direction: a.direction === 'up' ? 'up' : 'down',
  })),
  browser('wait', 'Wait for the page to finish something, up to 30 seconds.', object({ seconds: { type: 'number' } }, ['seconds']), false, (a) => ({
    tool: 'wait',
    seconds: Number(a.seconds ?? 1),
  })),
  browser(
    'run_js',
    'Run a short piece of JavaScript in the page and get its result as JSON: 5 lines at most. Use it to read what the page text does not show. Statements can end with return.',
    object({ code: string('The JavaScript to run, 5 lines at most.') }, ['code']),
    false,
    (a) => ({ tool: 'run_js', code: text(a.code) }),
  ),
  browser('snapshot', 'Look at the page again without acting.', object({}), false, () => ({ tool: 'snapshot' })),
  [
    'ask_user',
    {
      kind: 'ask_user',
      spec: {
        name: 'ask_user',
        description: 'Ask the person a question and wait for the answer. Use it when only they can decide or provide something.',
        schema: object({ question: string('One short, plain question.') }, ['question']),
      },
    },
  ],
  [
    'done',
    {
      kind: 'done',
      spec: {
        name: 'done',
        description: 'Finish the task with the answer for the person.',
        schema: object({ answer: string('The answer, written for a phone screen: short and plain, key facts first.') }, ['answer']),
      },
    },
  ],
]);

/** Code written by the model as an action stays this short, so each one is easy to read, log and judge. */
export const MAX_CODE_LINES = 5;
const MAX_CODE_LINE_LENGTH = 200;

/** Why a code action is refused, or undefined when it is within the limit. */
export function codeRefusal(code: string): string | undefined {
  const lines = code.split('\n').filter((line) => line.trim() !== '');
  if (lines.length > MAX_CODE_LINES) {
    return `Code actions are limited to ${MAX_CODE_LINES} lines and this one has ${lines.length}. Do one small thing per call, or use click, type and the other tools.`;
  }
  const long = lines.find((line) => line.length > MAX_CODE_LINE_LENGTH);
  if (long) return `A line of a code action may be at most ${MAX_CODE_LINE_LENGTH} characters, so that ${MAX_CODE_LINES} lines cannot hide a long script.`;
  return undefined;
}

export const TOOL_SPECS: ToolSpec[] = Object.values(TOOLS).map((entry) => entry.spec);

export const argText = text;

/** A short label for what an action did, using the element's role and name from the page it acted on. */
export function describeAction(action: Action, page: Observation): string {
  if (action.tool === 'navigate') return `navigate ${action.url}`;
  if (action.tool === 'click' || action.tool === 'type') {
    const element = page.elements.find((e) => e.ref === action.ref);
    return element ? `${element.role} "${element.name}"` : action.ref;
  }
  if (action.tool === 'scroll') return `scroll ${action.direction}`;
  return action.tool;
}

const elementLine = (e: Observation['elements'][number]): string => {
  const kind = e.role === 'textbox' && e.type && e.type !== 'text' ? ` (${e.type})` : '';
  return `${e.ref} ${e.role} "${e.name}"${kind}${e.value !== undefined ? ` = "${e.value}"` : ''}`;
};

/** The page as the model reads it. */
export function renderObservation(page: Observation): string {
  const lines = [`Address: ${page.url}`, `Title: ${page.title}`];
  if (page.tabCount > 1) lines.push(`Open tabs: ${page.tabCount}`);
  if (page.scrollY > 0) lines.push(`Scrolled down ${page.scrollY} px`);
  lines.push(`Elements (${page.elements.length}):`);
  for (const e of page.elements) lines.push(elementLine(e));
  lines.push('Text:', page.text || '(no text)');
  return lines.join('\n');
}

const samePage = (a: string, b: string): boolean => a.split('#')[0] === b.split('#')[0];
const NEW_TEXT_CAP = 1500;

/**
 * What an action changed on the page it was already on, or undefined when the whole page should be shown
 * (a different address, or so much changed that a report would be no shorter).
 * Saying only what changed keeps each step small and makes a newly opened menu or panel stand out.
 */
export function renderChange(before: Observation, after: Observation): string | undefined {
  if (!samePage(before.url, after.url) || before.title !== after.title) return undefined;
  const was = new Map(before.elements.map((e) => [e.ref, e]));
  const now = new Set(after.elements.map((e) => e.ref));
  const appeared = after.elements.filter((e) => !was.has(e.ref));
  const gone = before.elements.filter((e) => !now.has(e.ref));
  const changed = after.elements.filter((e) => {
    const old = was.get(e.ref);
    return old !== undefined && (old.name !== e.name || old.value !== e.value);
  });
  const oldLines = new Set(before.text.split('\n'));
  const newLines = new Set(after.text.split('\n'));
  const addedText = after.text.split('\n').filter((line) => !oldLines.has(line));
  const removedText = before.text.split('\n').filter((line) => !newLines.has(line)).length;
  if (appeared.length + gone.length + changed.length + addedText.length + removedText === 0) {
    return after.scrollY === before.scrollY ? 'Nothing on the page changed.' : `Nothing on the page changed. Scrolled to ${after.scrollY} px.`;
  }
  const lines = ['What changed on this page (everything else is as you last saw it):'];
  if (appeared.length > 0) lines.push(`Appeared (${appeared.length}):`, ...appeared.map(elementLine));
  if (changed.length > 0) lines.push(`Changed (${changed.length}):`, ...changed.map(elementLine));
  if (gone.length > 0) lines.push(`Gone (${gone.length}): ${gone.map((e) => e.ref).join(' ')}`);
  if (addedText.length > 0) lines.push('New text:', addedText.join('\n').slice(0, NEW_TEXT_CAP));
  if (removedText > 0) lines.push(`${removedText} line${removedText === 1 ? '' : 's'} of text went away.`);
  const report = lines.join('\n');
  return report.length < renderObservation(after).length * 0.6 ? report : undefined;
}

/**
 * The tool result the model sees after a browser action: the change it made when the page is the one
 * the model already saw, the whole page otherwise. Its first line stands alone.
 */
export function renderResult(label: string, action: Action, result: ActResult, notes: string[], page: Observation, before?: Observation): string {
  const what = action.tool === 'click' || action.tool === 'type' ? `${action.tool} ${action.ref} (${label})` : label;
  const status = result.ok ? 'ok' : `failed (${result.errorClass}): ${result.message}`;
  const lines = [`${what}: ${status}. Now at ${page.url} "${page.title}".`];
  if (result.ok && result.output) lines.push(`Result: ${result.output}`);
  lines.push(...notes, '', (before && renderChange(before, page)) ?? renderObservation(page));
  return lines.join('\n');
}

export const firstLine = (value: string): string => value.split('\n', 1)[0] ?? '';
