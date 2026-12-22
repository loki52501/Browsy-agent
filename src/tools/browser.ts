// The browser tools. One table, ACTIONS, has a row per action: its inputs, what it reaches on the
// page, why it might have to wait for the person, and how it runs. Every tool is built from a row,
// and the `actions` tool runs several rows in one call. All of them go through runSteps, so the
// stops, the click report and the page report are the same however an action is called.
import type { BrowserSession, CheckResult, Effect, Level, Target, Tool, ToolContext, ToolResult } from '../contracts.ts';
import { parseKeys } from '../browser/keys.ts';
import type { PageAction, PageData, PageRead, PageSession, Popup, Shot, Touch } from '../browser/page.ts';
import { ToolFailure, failureOf } from './failure.ts';
import { findFile, readHeld } from './files.ts';
import { actionIdOf, questionFor, stopFor, stopForCode } from './gate.ts';
import type { Stop } from './gate.ts';
import { EFFECT_WORDS, effectOf, nameElement, renderChange, renderPage } from './render.ts';
import { bool, list, mismatch, num, obj, str } from './schema.ts';
import type { Schema } from './schema.ts';

export type BrowserToolOptions = {
  /** The folder of files people sent, one folder per chat. Only the requesting chat's files can be uploaded. */
  filesDir: string;
};

type TargetArgs = { ref?: string; x?: number; y?: number };

/** The arguments of each browser action. */
export type ActionArgs = {
  navigate: { url: string };
  click: TargetArgs & { button?: 'left' | 'right' | 'middle'; count?: number };
  type: TargetArgs & { text: string; submit?: boolean };
  key: { keys: string };
  hover: TargetArgs;
  drag: { from: TargetArgs; to: TargetArgs };
  scroll: TargetArgs & { direction: 'up' | 'down' | 'left' | 'right'; pixels?: number };
  form_input: { ref: string; value: string | boolean | number };
  upload: { path: string; ref?: string };
  find: { query: string };
  read_page: Record<string, never>;
  read_text: { offset?: number };
  screenshot: Record<string, never>;
  zoom: { region: number[] };
  tabs: { op: 'list' | 'new' | 'switch' | 'close'; tab?: string; url?: string };
  wait: { seconds: number };
  run_js: { code: string };
};
export type ActionName = keyof ActionArgs;
/** One step of an `actions` call: an action's name with that action's arguments. */
export type BrowserAction = { [K in ActionName]: { action: K } & ActionArgs[K] }[ActionName];

/** What a browser tool returns in `data`, for the agent and the monitor. */
export type BrowserData = {
  steps: { action: ActionName; ok: boolean; line: string }[];
  /** Set when the call ended with a fresh read of the page. */
  page?: { url: string; title: string; fp: string; effect: Effect; tabCount: number; popup?: Popup };
  /** Pictures taken by screenshot and zoom, in order. */
  images?: Shot[];
  /** The index of a step that was left undone because it needs the person. */
  stoppedAt?: number;
};

type Env = { page: PageSession; ctx: ToolContext; opts: BrowserToolOptions };
/** `reads`: the step only looked, so the page need not be reported after it. `whole`: show the page in full. */
type Step = { line: string; reads?: true; whole?: true; image?: Shot };

type Def<A> = {
  description: string;
  inputs: Schema;
  family?: 'code';
  needsYes?: true;
  /** A rule the schema cannot say; returns the problem. */
  refine?(args: A): string | undefined;
  /** What to read off the page before acting: the target, or whatever has focus. */
  reach?(args: A): Target | 'focus';
  /** Why the action must wait for the person. Runs before anything is done. */
  stop?(args: A, touch: Touch, env: Env): Stop | undefined | Promise<Stop | undefined>;
  run(args: A, touch: Touch | undefined, env: Env): Promise<Step>;
};

// ---------- helpers ----------

const MAX_WAIT_S = 30;
export const MAX_CODE_LINES = 5;
const MAX_CODE_LINE_LENGTH = 200;

/** Why a code action is refused, or undefined when it is within the limit. Blank lines do not count. */
export function codeRefusal(code: string): string | undefined {
  const lines = code.split('\n').filter((line) => line.trim() !== '');
  if (lines.length === 0) return 'A code action needs code.';
  if (lines.length > MAX_CODE_LINES) {
    return `Code actions are limited to ${MAX_CODE_LINES} lines and this one has ${lines.length}. Do one small thing per call, or use click, type and the other tools.`;
  }
  const long = lines.find((line) => line.length > MAX_CODE_LINE_LENGTH);
  if (long) return `A line of a code action may be at most ${MAX_CODE_LINE_LENGTH} characters, so that ${MAX_CODE_LINES} lines cannot hide a long script.`;
  return undefined;
}

const TARGET: Record<string, Schema> = {
  ref: str('An element ref from the latest page, for example e12.'),
  x: num('A point instead of a ref: pixels from the left edge of the page view.'),
  y: num('Pixels from the top edge of the page view.'),
};
const POINT_OR_REF = obj(TARGET);

const targetOf = (args: TargetArgs): Target | undefined =>
  typeof args.ref === 'string' ? { ref: args.ref } : typeof args.x === 'number' && typeof args.y === 'number' ? { x: args.x, y: args.y } : undefined;

const targetProblem = (args: TargetArgs, name = 'target'): string | undefined => {
  if (args.ref !== undefined && (args.x !== undefined || args.y !== undefined)) return `Give the ${name} as a ref or as a point (x and y), not both.`;
  return targetOf(args) ? undefined : `Give the ${name} as a ref (for example e12) or as a point (x and y).`;
};

const must = (args: TargetArgs): Target => {
  const target = targetOf(args);
  if (!target) throw new ToolFailure('bad_args', 'Give the target as a ref or as a point (x and y).');
  return target;
};

/** How a target reads in a report: `e12 (button "Count")` or `(640, 300)`. */
const subject = (args: TargetArgs, touch?: Touch): string => {
  if (args.ref !== undefined) return touch?.target ? `${args.ref} (${touch.target.role || touch.target.tag} "${touch.target.name}")` : args.ref;
  return args.x !== undefined ? `(${args.x}, ${args.y})` : '';
};

async function call<A extends PageAction>(page: PageSession, action: A) {
  const result = await page.act(action);
  if (!result.ok) throw new ToolFailure(result.errorClass, result.message);
  return result;
}

async function read<K extends keyof PageData>(page: PageSession, action: PageAction & { tool: K }): Promise<PageData[K]> {
  const result = await call(page, action);
  // A session that only knows the slice-1 actions answers ok with nothing to show.
  if (result.data === undefined) throw new ToolFailure('unsupported', `This browser session cannot ${action.tool}.`);
  return result.data as PageData[K];
}

const pointOf = (touch: Touch | undefined): { x: number; y: number } => {
  if (!touch?.at) throw new ToolFailure('bad_args', 'That target has no place on the page.');
  return touch.at;
};

const abortableSleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });

/** What a click did, said with what it landed on: the gap that made "Book" do nothing on Cleartrip. */
function clickLine(args: TargetArgs, touch: Touch, verb: string): string {
  if (args.ref !== undefined) {
    return touch.cover
      ? `${verb} ${subject(args, touch)}: the click landed on ${nameElement(touch.cover)}, which lies on top of it, and not on ${args.ref}.`
      : `${verb} ${subject(args, touch)}: ok.`;
  }
  if (!touch.target || touch.target.tag === 'body' || touch.target.tag === 'html') return `${verb} ${subject(args)}: nothing is at that point but the page background.`;
  return `${verb} ${subject(args)}: hit ${nameElement(touch.target)}${touch.target.role || touch.target.frame !== undefined ? '' : ', which is not a button, link or field'}.`;
}

/** For actions that move the pointer to a ref without the click being the point: say when something else was in the way. */
const coverNote = (touch: Touch | undefined): string => (touch?.cover ? ` The pointer landed on ${nameElement(touch.cover)}, which lies on top of it.` : '');

// ---------- the table ----------

const ACTIONS: { [K in ActionName]: Def<ActionArgs[K]> } = {
  navigate: {
    description: 'Open a web address in the current tab. Give "back" or "forward" to move through the tab\'s history.',
    inputs: obj({ url: str('The full address, for example https://example.com/page, or "back" or "forward".') }, ['url']),
    async run({ url }, _touch, { page }) {
      const way = url.trim().toLowerCase();
      const result = way === 'back' || way === 'forward' ? await call(page, { tool: 'history', direction: way }) : await call(page, { tool: 'navigate', url });
      return { line: `navigate ${url}: ok.${result.output ? ` ${result.output}` : ''}` };
    },
  },
  click: {
    description:
      'Click an element by its ref, or a point of the page view by x and y. The result says what the click landed on, which is not always what was meant: a pop-up or banner may lie on top. Set button for a right or middle click, count 2 for a double click.',
    inputs: obj({ ...TARGET, button: str('Which mouse button. Default left.', ['left', 'right', 'middle']), count: num('1 for a click, 2 for a double click, 3 for a triple click. Default 1.') }),
    refine: (args) => targetProblem(args),
    reach: must,
    stop: (_args, touch) => stopFor({ presses: true }, touch),
    async run(args, touch, { page }) {
      const at = pointOf(touch);
      await call(page, { tool: 'click_at', ...at, ...(args.button ? { button: args.button } : {}), ...(args.count ? { count: args.count } : {}) });
      const verb = args.button && args.button !== 'left' ? `${args.button} click` : args.count === 2 ? 'double click' : 'click';
      return { line: clickLine(args, touch as Touch, verb) };
    },
  },
  type: {
    description:
      'Replace the text in a field, or pick an option of a select by its text. Name the field by ref or by a point; with neither, the text goes in at the caret of whatever has focus. Set submit to press Enter afterwards.',
    inputs: obj({ ...TARGET, text: str('The text to put in the field.'), submit: bool('Press Enter afterwards.') }, ['text']),
    refine: (args) => (args.ref === undefined && args.x === undefined && args.y === undefined ? undefined : targetProblem(args)),
    reach: (args) => targetOf(args) ?? 'focus',
    // Typing into a target clicks it first, so the click is judged as well as the text.
    stop: (args, touch) => stopFor({ enters: true, presses: targetOf(args) !== undefined, submits: args.submit === true }, touch),
    async run(args, touch, { page }) {
      const submit = args.submit === true ? { submit: true } : {};
      if (args.ref !== undefined) {
        if (!touch?.target?.field) throw new ToolFailure('bad_args', `${subject(args, touch)} is not a field, so nothing was typed. Click it, then type with no ref to type at the caret.`);
        const result = await call(page, { tool: 'type', ref: args.ref, text: args.text, ...submit });
        return { line: `type ${subject(args, touch)}: ok.${result.output ? ` ${result.output}` : ''}${coverNote(touch)}` };
      }
      if (targetOf(args)) {
        await call(page, { tool: 'type_at', ...pointOf(touch), text: args.text, ...submit });
        return { line: `type ${subject(args)}: ok${touch?.target ? `, into ${nameElement(touch.target)}` : ''}.` };
      }
      if (!touch?.target) throw new ToolFailure('bad_args', 'Nothing has focus. Name the field by ref or by a point.');
      await call(page, { tool: 'insert_text', text: args.text, ...submit });
      return { line: `type into ${nameElement(touch.target)}: ok.` };
    },
  },
  key: {
    description:
      'Press keys on whatever has focus: one key ("Enter", "Escape", "Tab", "ArrowDown", "a"), a chord ("ctrl+a", "shift+Tab"), or several separated by spaces ("Tab Tab Enter").',
    inputs: obj({ keys: str('The key, chord or space-separated keys to press.') }, ['keys']),
    refine({ keys }) {
      const presses = parseKeys(keys);
      return typeof presses === 'string' ? presses : undefined;
    },
    reach: () => 'focus',
    stop({ keys }, touch) {
      const presses = parseKeys(keys);
      if (typeof presses === 'string') return undefined;
      const enter = presses.some((press) => press.key === 'Enter');
      return stopFor(
        {
          enters: presses.some((press) => (press.text !== undefined && press.key !== 'Enter') || press.commands?.includes('paste')),
          presses: enter || presses.some((press) => press.key === ' '),
          submits: enter,
        },
        touch,
      );
    },
    async run({ keys }, touch, { page }) {
      await call(page, { tool: 'key', keys });
      return { line: `key ${keys}${touch?.target ? ` on ${nameElement(touch.target)}` : ''}: ok.` };
    },
  },
  hover: {
    description: 'Move the pointer over an element or a point without clicking, to open a menu or show a tooltip.',
    inputs: obj(TARGET),
    refine: (args) => targetProblem(args),
    reach: must,
    async run(args, touch, { page }) {
      await call(page, { tool: 'hover', ...pointOf(touch) });
      return { line: `hover ${subject(args, touch)}: ok.${coverNote(touch)}` };
    },
  },
  drag: {
    description: 'Press the mouse on one element or point, move to another, and release: for sliders, handles and things that are dragged.',
    inputs: obj({ from: { ...POINT_OR_REF, description: 'Where to press: {"ref": "e12"} or {"x": 100, "y": 200}.' }, to: { ...POINT_OR_REF, description: 'Where to release, in the same form.' } }, ['from', 'to']),
    refine: (args) => targetProblem(args.from, '"from"') ?? targetProblem(args.to, '"to"'),
    reach: (args) => must(args.from),
    stop: (_args, touch) => stopFor({ presses: true }, touch),
    async run(args, touch, { page }) {
      // Bringing the far end into view may move the near end, so the near end is read again where it now is.
      const end = await read(page, { tool: 'probe', target: must(args.to), scroll: 'nearest' });
      const start = await read(page, { tool: 'probe', target: must(args.from), scroll: 'none' }).catch((error) => {
        if (failureOf(error).errorClass !== 'bad_args') throw error;
        throw new ToolFailure('bad_args', 'The two ends are not on screen together. Scroll so that both are, then drag.');
      });
      await call(page, { tool: 'drag', from: pointOf(start), to: pointOf(end) });
      return { line: `drag ${subject(args.from, touch)} to ${subject(args.to, end)}: ok.` };
    },
  },
  scroll: {
    description: 'Scroll the page most of a screen up or down. Name an element or a point to scroll what is under it (a list, a panel, a map); set pixels for an exact distance; left and right also work.',
    inputs: obj({ direction: str('Which way.', ['up', 'down', 'left', 'right']), ...TARGET, pixels: num('How far. Default: most of a screen.') }, ['direction']),
    refine: (args) => (args.ref === undefined && args.x === undefined && args.y === undefined ? undefined : targetProblem(args)),
    reach: (args) => targetOf(args) ?? 'focus',
    async run(args, touch, { page }) {
      const view = (touch as Touch).view;
      const target = targetOf(args);
      if (!target && args.pixels === undefined && (args.direction === 'up' || args.direction === 'down')) {
        const result = await call(page, { tool: 'scroll', direction: args.direction });
        return { line: `scroll ${args.direction}: ok.${result.output ? ` ${result.output}` : ''}` };
      }
      const sideways = args.direction === 'left' || args.direction === 'right';
      const distance = (args.pixels ?? Math.round((sideways ? view.w : view.h) * 0.8)) * (args.direction === 'up' || args.direction === 'left' ? -1 : 1);
      const at = target ? pointOf(touch) : { x: Math.round(view.w / 2), y: Math.round(view.h / 2) };
      await call(page, { tool: 'wheel', ...at, dx: sideways ? distance : 0, dy: sideways ? 0 : distance });
      return { line: `scroll ${args.direction}${target ? ` at ${subject(args, touch)}` : ''}: ok.` };
    },
  },
  form_input: {
    description:
      'Set a form field directly, without typing: text for a text, number or date field (a date as YYYY-MM-DD), the option text for a select, true or false for a checkbox or radio button.',
    inputs: obj({ ref: str('The field ref, for example e12.'), value: { anyOf: [{ type: 'string' }, { type: 'boolean' }, { type: 'number' }], description: 'must be a string, true or false, or a number' } }, ['ref', 'value']),
    reach: ({ ref }) => ({ ref }),
    stop: (_args, touch) => stopFor({ enters: true }, touch),
    async run(args, touch, { page }) {
      if (!touch?.target?.field) throw new ToolFailure('bad_args', `${subject(args, touch)} is not a form field. Nothing was set.`);
      const result = await call(page, { tool: 'set_value', ref: args.ref, value: typeof args.value === 'number' ? String(args.value) : args.value });
      return { line: `form_input ${subject(args, touch)}: ok.${result.output ? ` ${result.output}` : ''}` };
    },
  },
  upload: {
    description:
      'Put a file the person sent into a file field of the page. Give the ref of the field, or of its button or label; with no ref the page must have exactly one file field. The person is asked first.',
    inputs: obj({ path: str('The file, by the name or path it was received under.'), ref: str('The ref of the file field, its button or its label.') }, ['path']),
    needsYes: true,
    reach: ({ ref }) => (ref ? { ref } : 'focus'),
    async stop({ path }, _touch, { opts, ctx }) {
      const file = await findFile(opts.filesDir, ctx.chatId, path);
      return { reason: 'needs_yes', what: `upload "${file.name}" (${file.bytes} bytes) to the page` };
    },
    async run({ path, ref }, _touch, { page, opts, ctx }) {
      const file = await findFile(opts.filesDir, ctx.chatId, path);
      const base64 = (await readHeld(file)).toString('base64');
      const result = await call(page, { tool: 'set_files', ...(ref ? { ref } : {}), files: [{ name: file.name, mime: file.mime, base64 }] });
      return { line: `upload ${file.name}: ok.${result.output ? ` ${result.output}` : ''}` };
    },
  },
  find: {
    description:
      'Find elements and pieces of text anywhere on the page that hold all the given words, beyond what the element list shows. Each result has a ref you can click and its place on the page.',
    inputs: obj({ query: str('Words to look for, for example "search" or "close" or "departure date".') }, ['query']),
    async run({ query }, _touch, { page }) {
      const { total, found } = await read(page, { tool: 'find', query });
      if (found.length === 0) return { line: `Nothing on the page matches "${query}".`, reads: true };
      const lines = found.map((f) => `${f.ref} ${f.role} "${f.name}" at (${f.x}, ${f.y})${f.onScreen ? '' : ' (off screen; a click scrolls to it)'}`);
      return { line: [`Found ${total} for "${query}"${total > found.length ? `, the first ${found.length}` : ''}:`, ...lines].join('\n'), reads: true };
    },
  },
  read_page: {
    description: 'Read the page again in full without acting: its address, its elements with refs, a pop-up if one covers it, and its text.',
    inputs: obj({}),
    run: async () => ({ line: 'read_page: ok.', whole: true }),
  },
  read_text: {
    description: 'Read the page as plain text, the article or main part when there is one, without the element list. Long pages come in parts: pass the offset the previous part ended at.',
    inputs: obj({ offset: num('The character to start from. Default 0.') }),
    async run({ offset }, _touch, { page }) {
      const part = await read(page, { tool: 'read_text', ...(offset === undefined ? {} : { offset }) });
      const end = part.offset + part.text.length;
      const more = end < part.total ? `\nMore follows: call read_text with offset ${end}.` : '';
      return { line: `Text of "${part.title}" (${part.url}), characters ${part.offset} to ${end} of ${part.total}:\n${part.text || '(no text)'}${more}`, reads: true };
    },
  },
  screenshot: {
    description: 'Take a picture of the page view. Use it when the element list and text do not explain what is on screen. A point in the picture is the same point on the page.',
    inputs: obj({}),
    async run(_args, _touch, { page }) {
      const image = await read(page, { tool: 'screenshot' });
      return { line: `Screenshot of the page view, ${image.region.width} by ${image.region.height}. A point in it is the same point on the page.`, reads: true, image };
    },
  },
  zoom: {
    description: 'Take an enlarged picture of one rectangle of the page view, to read small text or a crowded part such as a seat map.',
    inputs: obj({ region: { type: 'array', items: { type: 'number' }, description: 'The rectangle as [left, top, right, bottom] in page view pixels.' } }, ['region']),
    refine({ region }) {
      const [left = 0, top = 0, right = 0, bottom = 0] = region;
      return region.length === 4 && right > left && bottom > top ? undefined : 'The region must be [left, top, right, bottom] with right beyond left and bottom beyond top.';
    },
    async run({ region }, _touch, { page }) {
      const [left = 0, top = 0, right = 0, bottom = 0] = region;
      const image = await read(page, { tool: 'screenshot', region: { x: left, y: top, width: right - left, height: bottom - top } });
      const times = Math.round((image.width / (right - left)) * 10) / 10;
      return { line: `Zoomed on (${left}, ${top}) to (${right}, ${bottom}), enlarged ${times} times. Points for other tools are still page points, not points in this picture.`, reads: true, image };
    },
  },
  tabs: {
    description: 'List the open tabs, open a new one, switch to one, or close one. A link or button that opened a new tab leaves you on the old one until you switch.',
    inputs: obj({ op: str('What to do.', ['list', 'new', 'switch', 'close']), tab: str('The tab to switch to or close, for example t2.'), url: str('For a new tab: the address to open in it.') }, ['op']),
    refine: (args) => ((args.op === 'switch' || args.op === 'close') && !args.tab ? `tabs ${args.op} needs "tab", for example t2.` : undefined),
    async run(args, _touch, { page }) {
      const result = await call(page, { tool: 'tabs', op: args.op, ...(args.tab ? { tab: args.tab } : {}), ...(args.url ? { url: args.url } : {}) });
      if (result.data === undefined) throw new ToolFailure('unsupported', 'This browser session cannot work with tabs.');
      const line = `tabs ${args.op}${args.tab ? ` ${args.tab}` : ''}: ok.\n${result.output ?? ''}`;
      return args.op === 'list' ? { line, reads: true } : { line, whole: true };
    },
  },
  wait: {
    description: `Wait for the page to finish something, up to ${MAX_WAIT_S} seconds. It returns as soon as the page has changed and settled; on a queue or waiting room page it waits the whole time.`,
    inputs: obj({ seconds: num('The longest to wait.') }, ['seconds']),
    refine: ({ seconds }) => (seconds >= 0 ? undefined : 'wait needs a number of seconds, 0 or more.'),
    async run({ seconds }, _touch, { page, ctx }) {
      // A stop ends the wait at once; the page's own wait runs out by itself.
      const result = await Promise.race([call(page, { tool: 'wait', seconds }), abortableSleep(MAX_WAIT_S * 1000 + 1000, ctx.signal).then(() => undefined)]);
      return { line: `wait ${seconds} s: ok.${result?.output ? ` ${result.output}` : ''}` };
    },
  },
  run_js: {
    description: `Run a short piece of JavaScript in the page and get its result as JSON: ${MAX_CODE_LINES} lines at most, each at most ${MAX_CODE_LINE_LENGTH} characters. Use it to read what the page text does not show. Statements can end with return.`,
    inputs: obj({ code: str(`The JavaScript to run: ${MAX_CODE_LINES} lines at most, each at most ${MAX_CODE_LINE_LENGTH} characters.`) }, ['code']),
    family: 'code',
    refine: ({ code }) => codeRefusal(code),
    reach: () => 'focus',
    stop: ({ code }, touch) => stopForCode(code, touch),
    async run({ code }, _touch, { page }) {
      const result = await call(page, { tool: 'run_js', code });
      return { line: `run_js: ok.\nResult: ${result.output ?? 'undefined'}` };
    },
  },
};

export const ACTION_NAMES = Object.keys(ACTIONS) as ActionName[];

// ---------- one runner for every call ----------

/** The page as the model last read it, per browser, so a report can say only what changed since. */
const seen = new WeakMap<BrowserSession, PageRead>();

/** Forget what was last read of a browser's page: the next report shows the page in full. */
export const forgetPage = (browser: BrowserSession): void => void seen.delete(browser);

const WORKER_ONLY: readonly Level[] = ['worker'];

function checkStep(name: ActionName, args: Record<string, unknown>, level: Level): CheckResult {
  if (!WORKER_ONLY.includes(level)) return { ok: false, message: `${name} is a browser tool; a ${level} has no browser. Give the job to a worker.` };
  const def = ACTIONS[name] as Def<Record<string, unknown>>;
  const problem = mismatch(def.inputs, args) ?? def.refine?.(args);
  return problem ? { ok: false, message: problem } : { ok: true };
}

const briefly = (step: BrowserAction): string => {
  const at = step as TargetArgs;
  return `${step.action}${typeof at.ref === 'string' ? ` ${at.ref}` : typeof at.x === 'number' ? ` (${at.x}, ${at.y})` : ''}`;
};

const hostOfUrl = (url: string | undefined): string => {
  try {
    return url ? new URL(url).host : '';
  } catch {
    return '';
  }
};

/**
 * Run steps in order and stop at the first that fails. A step that would pay, type a password or
 * needs a yes is never run without ctx.approved naming it: as the first step it is returned as
 * needs_you with nothing done; later in a batch the batch stops before it and says so.
 */
async function runSteps(steps: BrowserAction[], ctx: ToolContext, opts: BrowserToolOptions, batch: boolean): Promise<ToolResult> {
  if (!ctx.browser) return { kind: 'error', errorClass: 'no_browser', message: 'This agent has no browser.' };
  // Every session made by cdpSession takes the full set of actions, also through a wrapper that
  // forwards act() and observe(). One that does not answers a probe with no data and is reported as unsupported.
  const page = ctx.browser as PageSession;
  const env: Env = { page, ctx, opts };
  const data: BrowserData = { steps: [] };
  const lines: string[] = [];
  const images: Shot[] = [];
  let failure: { errorClass: string; message: string } | undefined;
  let report = false;
  let whole = false;

  for (const [index, step] of steps.entries()) {
    const numbered = batch ? `${index + 1}. ` : '';
    const def = ACTIONS[step.action] as Def<any>;
    const { action, ...args } = step;
    try {
      if (ctx.signal.aborted) throw new ToolFailure('stopped', 'The task was stopped.');
      const reach = def.reach?.(args);
      const touch = reach ? await read(page, { tool: 'probe', target: reach }) : undefined;
      const stop = touch ? await def.stop?.(args, touch, env) : undefined;
      if (stop) {
        const actionId = actionIdOf(action, args, touch);
        if (ctx.approved !== actionId) {
          if (index === 0) return { kind: 'needs_you', reason: stop.reason, question: questionFor(stop, hostOfUrl(touch?.url)), actionId };
          lines.push(`${numbered}${briefly(step)}: not done. It would ${stop.what}, which needs the person. Call it on its own.`);
          data.stoppedAt = index;
          break;
        }
      }
      const done = await def.run(args, touch, env);
      lines.push(numbered + done.line);
      data.steps.push({ action, ok: true, line: done.line });
      if (done.image) images.push(done.image);
      if (!done.reads) report = true;
      if (done.whole) whole = true;
    } catch (error) {
      failure = failureOf(error);
      const line = `${briefly(step)}: failed (${failure.errorClass}): ${failure.message}`;
      lines.push(numbered + line);
      data.steps.push({ action, ok: false, line });
      report = true;
      break;
    }
  }
  const ran = data.steps.length + (data.stoppedAt === undefined ? 0 : 1);
  if (ran < steps.length) lines.push(ran + 1 === steps.length ? `Step ${ran + 1} was not run.` : `Steps ${ran + 1} to ${steps.length} were not run.`);

  if (report && !['disconnected', 'unsupported', 'stopped'].includes(failure?.errorClass ?? '')) {
    try {
      const after = await page.observe();
      const before = seen.get(ctx.browser);
      const effect = effectOf(before, after);
      seen.set(ctx.browser, after);
      data.page = { url: after.url, title: after.title, fp: after.fp, effect, tabCount: after.tabCount, ...(after.popup ? { popup: after.popup } : {}) };
      lines.push(`Now at ${after.url} "${after.title}".`);
      if (effect === 'new_tab') lines.push('A new tab opened. You are still on this one; use tabs to list and switch.');
      if (before?.popup && !after.popup && effect !== 'navigated') lines.push('The pop-up is gone.');
      lines.push('', (!whole && before && renderChange(before, after)) || renderPage(after));
    } catch (error) {
      failure ??= { errorClass: 'unreadable', message: '' };
      lines.push(`The page could not be read: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (images.length > 0) data.images = images;
  const text = lines.join('\n');
  if (failure) return { kind: 'error', errorClass: failure.errorClass, message: text };
  return { kind: 'ok', output: text, ...(data.page ? { changed: EFFECT_WORDS[data.page.effect] } : {}), data };
}

// ---------- the tools ----------

const badArgs = (message: string): ToolResult => ({ kind: 'error', errorClass: 'bad_args', message });

function actionTool(name: ActionName, opts: BrowserToolOptions): Tool {
  const def = ACTIONS[name] as Def<Record<string, unknown>>;
  return {
    name,
    description: def.description,
    inputs: def.inputs,
    family: def.family ?? 'browser',
    levels: WORKER_ONLY,
    scope: { kind: 'everywhere' },
    needsYes: def.needsYes ?? false,
    answersLater: false,
    check: (args, ctx) => checkStep(name, args, ctx.level),
    async run(args, ctx) {
      const checked = checkStep(name, args, ctx.level);
      if (!checked.ok) return badArgs(checked.message);
      return runSteps([{ action: name, ...args } as BrowserAction], ctx, opts, false);
    },
  };
}

function checkBatch(args: Record<string, unknown>, level: Level): CheckResult {
  const problem = mismatch(BATCH_INPUTS, args);
  if (problem) return { ok: false, message: problem };
  for (const [index, step] of (args.actions as Record<string, unknown>[]).entries()) {
    const { action, ...rest } = step as BrowserAction;
    const checked = checkStep(action, rest, level);
    if (!checked.ok) return { ok: false, message: `Step ${index + 1} (${action}): ${checked.message}` };
  }
  return { ok: true };
}

const BATCH_INPUTS = obj(
  {
    actions: list(
      { type: 'object', properties: { action: str('The name of the action.', ACTION_NAMES) }, required: ['action'] },
      'The steps, in order. Each is an object with "action" and that action\'s own arguments, for example {"action": "type", "ref": "e4", "text": "Goa"}.',
    ),
  },
  ['actions'],
);

function batchTool(opts: BrowserToolOptions): Tool {
  return {
    name: 'actions',
    description:
      'Do several browser actions in one call, in order, stopping at the first that fails. Use it when the next steps do not depend on seeing the page in between, such as filling a form. The page is reported once, at the end. ' +
      `Actions: ${ACTION_NAMES.join(', ')}; each takes the arguments of the tool of the same name.`,
    inputs: BATCH_INPUTS,
    family: 'browser',
    levels: WORKER_ONLY,
    scope: { kind: 'everywhere' },
    needsYes: false,
    answersLater: false,
    check: (args, ctx) => checkBatch(args, ctx.level),
    async run(args, ctx) {
      const checked = checkBatch(args, ctx.level);
      if (!checked.ok) return badArgs(checked.message);
      return runSteps(args.actions as BrowserAction[], ctx, opts, true);
    },
  };
}

/** One tool per row of the table, and `actions` to run several rows in one call. */
export function browserTools(opts: BrowserToolOptions): Tool[] {
  return [...ACTION_NAMES.map((name) => actionTool(name, opts)), batchTool(opts)];
}
