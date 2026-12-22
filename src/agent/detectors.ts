// The supervisor's eyes: pure functions over step records and pages. No I/O.
import type { Anomaly, AnomalyType, Effect, PageElement, Remedy, StepRecord } from '../contracts.ts';

export const ANOMALY_TYPES: readonly AnomalyType[] = ['loop', 'oscillation', 'error_streak', 'stall', 'observe_loop', 'budget', 'blocked'];

const LOOP_REPEATS = 3;
const ERROR_STREAK = 3;
const OBSERVE_REPEATS = 3;
const STALL_WINDOW = 8;
const OSCILLATION_WINDOW = 8;
const BUDGET_SHARE = 0.8;

/** Effects that count as the page moving forward. */
const PROGRESS: ReadonlySet<Effect> = new Set(['navigated', 'new_tab', 'changed']);
/** Effects where nothing at all happened. */
const STILL: ReadonlySet<Effect> = new Set(['none', 'read']);

export const sansHash = (url: string): string => {
  const hash = url.indexOf('#');
  return hash < 0 ? url : url.slice(0, hash);
};

/** How many steps at the end of `steps` satisfy `holds`. */
const trailingRun = (steps: StepRecord[], holds: (step: StepRecord) => boolean): number => {
  let count = 0;
  for (let k = steps.length - 1; k >= 0 && holds(steps[k]!); k--) count++;
  return count;
};

type DetectOptions = { maxSteps?: number; recent?: Anomaly[] };
type Rule = (steps: StepRecord[], last: StepRecord, opts: DetectOptions) => Anomaly | undefined;

const RULES: Rule[] = [
  function loop(steps, last) {
    if (!last.mutating) return undefined;
    const count = trailingRun(steps, (s) => s.mutating && s.sig === last.sig && s.fpAfter === last.fpAfter && !PROGRESS.has(s.effect));
    if (count < LOOP_REPEATS) return undefined;
    return { type: 'loop', severity: 'high', evidence: { sig: last.sig, count, ...(last.label ? { label: last.label } : {}) } };
  },
  function oscillation(steps) {
    const visits: string[] = [];
    for (const step of steps.slice(-OSCILLATION_WINDOW)) {
      const url = sansHash(step.urlAfter);
      if (visits.at(-1) !== url) visits.push(url);
    }
    const [a, b, c, d] = visits.slice(-4);
    if (visits.length < 4 || a !== c || b !== d || a === b) return undefined;
    return { type: 'oscillation', severity: 'medium', evidence: { urls: [a, b] } };
  },
  function errorStreak(steps, last) {
    const count = trailingRun(steps, (s) => !s.ok);
    if (count < ERROR_STREAK) return undefined;
    return { type: 'error_streak', severity: 'high', evidence: { count, ...(last.errorClass ? { errorClass: last.errorClass } : {}) } };
  },
  function stall(steps, last) {
    const window = steps.slice(-STALL_WINDOW);
    if (window.length < STALL_WINDOW || !window.every((s) => STILL.has(s.effect))) return undefined;
    return { type: 'stall', severity: 'high', evidence: { count: window.length, url: last.urlAfter } };
  },
  function observeLoop(steps, last) {
    if (last.mutating) return undefined;
    const count = trailingRun(steps, (s) => !s.mutating && s.fpAfter === last.fpAfter);
    if (count < OBSERVE_REPEATS) return undefined;
    return { type: 'observe_loop', severity: 'low', evidence: { count } };
  },
  function budget(steps, _last, opts) {
    if (!opts.maxSteps || steps.length !== Math.ceil(opts.maxSteps * BUDGET_SHARE)) return undefined;
    return { type: 'budget', severity: 'medium', evidence: { used: steps.length, max: opts.maxSteps } };
  },
];

/** Anomalies in the step history. A type in `opts.recent` is not raised again (cooldown). */
export function detect(steps: StepRecord[], opts: DetectOptions = {}): Anomaly[] {
  const last = steps.at(-1);
  if (!last) return [];
  const cooling = new Set((opts.recent ?? []).map((a) => a.type));
  const found: Anomaly[] = [];
  for (const rule of RULES) {
    const anomaly = rule(steps, last, opts);
    if (anomaly && !cooling.has(anomaly.type)) found.push(anomaly);
  }
  return found;
}

export type PageState = { url: string; fp: string; tabCount: number; scrollY: number; mutations?: number };

/** What an action did to the page, judged from the page before and after. */
export function effectOf(pre: PageState, post: PageState): Effect {
  if (post.tabCount > pre.tabCount) return 'new_tab';
  if (sansHash(post.url) !== sansHash(pre.url)) return 'navigated';
  if (post.fp !== pre.fp || (post.mutations ?? 0) > 0) return 'changed';
  if (post.scrollY !== pre.scrollY) return 'scrolled';
  return 'none';
}

const SIG_IGNORED = new Set(['intent']);
const SIG_NORMALIZE: Record<string, (value: unknown) => string> = {
  url: (value) => {
    try {
      const url = new URL(String(value));
      url.hash = '';
      return url.href;
    } catch {
      return String(value).trim();
    }
  },
  code: (value) => String(value).replace(/\s+/g, ' ').trim(),
};

/** A signature that is equal for the same action, whatever the key order, code whitespace, case of host or URL fragment. */
export function sigOf(tool: string, args: Record<string, unknown>): string {
  const parts = Object.keys(args)
    .filter((key) => !SIG_IGNORED.has(key) && args[key] !== undefined)
    .sort()
    .map((key) => {
      const value = args[key];
      const normalize = SIG_NORMALIZE[key];
      return normalize ? normalize(value) : typeof value === 'string' ? value : JSON.stringify(value);
    });
  return [tool, ...parts].join(':');
}

export type PageKind = 'ok' | 'captcha' | 'login_wall' | 'error_page';
type PageLike = { title: string; text: string; elements: Pick<PageElement, 'role' | 'name' | 'type'>[] };

const CAPTCHA_TITLE = /captcha|just a moment|attention required|security check|are you a robot/i;
const CAPTCHA_TEXT = /verify (that )?you are (a )?human|are you a robot|i'?m not a robot|checking your browser|checking if the site connection is secure|press (and|&) hold|unusual traffic from your/i;
const SIGN_IN = /\b(sign|log)[ -]?in\b|\blogin\b|\bauthenticat/i;
const ERROR_TITLE = /^\s*[45]\d\d\b|\bnot found\b|\baccess denied\b|\bforbidden\b|\binternal server error\b|\bbad gateway\b|\bservice unavailable\b/i;
const ERROR_TEXT = /this site can.t be reached|this page isn.t working|\bERR_[A-Z_]{4,}\b|your connection is not private/i;

const PAGE_RULES: { kind: Exclude<PageKind, 'ok'>; holds: (page: PageLike) => boolean }[] = [
  { kind: 'captcha', holds: (p) => CAPTCHA_TITLE.test(p.title) || CAPTCHA_TEXT.test(p.text.slice(0, 3000)) },
  {
    kind: 'login_wall',
    holds: (p) => p.elements.some((e) => e.type === 'password') && p.text.length < 2000 && SIGN_IN.test(`${p.title}\n${p.text.slice(0, 600)}`),
  },
  { kind: 'error_page', holds: (p) => ERROR_TITLE.test(p.title) || (p.text.length < 800 && ERROR_TEXT.test(p.text)) },
];

/** What kind of page this is: an ordinary one, or a wall the agent must not or cannot get past alone. */
export function classifyPage(page: PageLike): { kind: PageKind } {
  return { kind: PAGE_RULES.find((rule) => rule.holds(page))?.kind ?? 'ok' };
}

/** The `blocked` anomaly for a page that is not ordinary, if any. */
export function pageAnomaly(page: PageLike & { url?: string }): Anomaly | undefined {
  const { kind } = classifyPage(page);
  if (kind === 'ok') return undefined;
  return { type: 'blocked', severity: kind === 'error_page' ? 'medium' : 'high', evidence: { kind, title: page.title, ...(page.url ? { url: page.url } : {}) } };
}

const times = (count: unknown): string => (typeof count === 'number' ? `${count} times` : 'several times');
const BLOCKED: Record<string, Remedy> = {
  // The owner asked for CAPTCHAs to be solved: the captcha tool tries Notte's solver, and hands the page
  // to the person (who gets a live link) only when it cannot.
  captcha: {
    kind: 'course_correct',
    message: 'The page shows a human check (CAPTCHA). Call captcha and wait for it, then read the page and go on.',
  },
  login_wall: {
    kind: 'ask_user',
    message: 'The page asks to sign in, and I do not enter passwords. Please sign in in the browser or live view, then reply here so I can continue.',
  },
  error_page: { kind: 'course_correct', message: 'The page shows an error. Go back, check the address, or try another route.' },
};
const LOG_IN_REMEDY: Remedy = {
  kind: 'course_correct',
  message: "The page asks to sign in. Call log_in with the refs of the login form's fields and its button: it logs in with the person's own login from their vault, and asks them for it when the vault has none for this site.",
};

const REMEDIES: Record<AnomalyType, (evidence: Record<string, unknown>) => Remedy> = {
  loop: (e) => ({
    kind: 'course_correct',
    message: `You repeated ${e.label ?? e.sig ?? 'the same action'} ${times(e.count)} and the page did not change. Stop repeating it: pick a different element, try another route, or navigate straight to the page you need.`,
  }),
  oscillation: (e) => {
    const [a, b] = Array.isArray(e.urls) ? e.urls : [];
    return {
      kind: 'course_correct',
      message: `You are going back and forth between ${a && b ? `${a} and ${b}` : 'two pages'}. Decide what you need from each page and take a different path.`,
    };
  },
  error_streak: (e) => ({
    kind: 'course_correct',
    message: `Your last ${typeof e.count === 'number' ? e.count : 'few'} actions failed${e.errorClass ? ` (${e.errorClass})` : ''}. Take a snapshot to see the page as it is now, then change approach.`,
  }),
  stall: (e) => ({
    kind: 'course_correct',
    message: `${typeof e.count === 'number' ? e.count : 'Many'} actions in a row changed nothing on the page. Change approach: try a different element, go to another page, or finish with what you have.`,
  }),
  observe_loop: (e) => ({
    kind: 'course_correct',
    message: `You have looked at the same page ${times(e.count)} without acting. Act on what you see, or call done if you have the answer.`,
  }),
  budget: (e) => ({
    kind: 'wrap_up',
    message: `You have used ${e.used ?? 'most'} of ${e.max ?? 'your'} steps. Finish now: call done with the best answer you have, and say what is still missing.`,
  }),
  blocked: (e) =>
    BLOCKED[String(e.kind)] ?? {
      kind: 'ask_user',
      message: 'The page blocks automated access. Please look at it in the browser or live view and tell me how to continue.',
    },
};

/** With `logIn`, the agent has log_in, so a sign-in page is its to get past from the person's vault. */
export function remedyFor(anomaly: Pick<Anomaly, 'type' | 'evidence'>, opts: { logIn?: boolean } = {}): Remedy {
  if (opts.logIn && anomaly.type === 'blocked' && anomaly.evidence.kind === 'login_wall') return LOG_IN_REMEDY;
  return REMEDIES[anomaly.type](anomaly.evidence);
}
