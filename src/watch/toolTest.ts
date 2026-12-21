// Trying a learned tool before an agent may use it: a safety check read from its source, then
// three runs, each in a fresh browser, all of which must pass. Also the one way a learned tool's
// code is loaded, so every caller gets the same check and the same fence around the browser.
import type { ActResult, BrowserProvider, BrowserSession, CheckResult, Observation, SessionId, Tool, ToolContext, ToolResult, ToolTest, ToolTestRun, ToolVersion } from '../contracts.ts';
import { siteOf } from '../monitor/model.ts';
import { siteKey } from './library.ts';

export type Refusal = 'paying' | 'password' | 'sending' | 'deleting' | 'other_host' | 'outside_page';

const PAYING = /\b(pay|pays|paying|payment|payments|checkout|check out|purchase|purchases|buy now|place order|credit card|card number|cvv|cvc|billing)\b/;

/** Matched against the source with identifiers split into lower-case words (`placeOrder` reads "place order"). */
const WORD_RULES: Array<{ refuses: Refusal; pattern: RegExp }> = [
  { refuses: 'paying', pattern: PAYING },
  { refuses: 'password', pattern: /\b(password|passwords|passwd|pwd|passcode|passphrase|otp|pin code)\b/ },
  { refuses: 'sending', pattern: /\b(send|sends|sending|email|emails|e mail|mailto|compose|reply|tweet|invite|post (a )?(comment|message|review|reply))\b/ },
  {
    refuses: 'deleting',
    pattern: /\b(delete|deletes|deleting|deletion|remove|removes|removing|erase|destroy|unsubscribe|deactivate|close account|cancel (order|booking|subscription|reservation|account))\b/,
  },
];

/** Ways out of the page and into the machine or the network. Matched against the source as written. */
const OUTSIDE_PAGE = /\b(import|require|process|globalThis|eval|Function|constructor|fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon|child_process)\b/;
const ADDRESS = /\b(?:https?|wss?|ftp):\/\/[^\s'"`<>)\\]+/gi;
const HOST_ENDED = /^[a-z]+:\/\/[^/?#]+[/?#]/i;
const BARE_ADDRESS = /(?:^|[^:\w/])\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)+)/gi;

const WHY: Record<Refusal, string> = {
  paying: 'it pays or reaches a checkout',
  password: 'it handles a password',
  sending: 'it sends a message',
  deleting: 'it deletes something',
  other_host: 'it reaches another site',
  outside_page: 'it reaches outside the page',
};

const refuse = (refuses: Refusal, found: string): CheckResult => ({ ok: false, message: `Refused (${refuses}): ${WHY[refuses]}, at "${found.trim()}".` });

const onHosts = (host: string | null, allowed: string[]): boolean =>
  host !== null && allowed.some((a) => siteKey(host) === siteKey(a) || siteKey(host).endsWith(`.${siteKey(a)}`));

/** The hosts a version may touch: its site when it has one, and where its test starts. */
export function hostsOf(version: Pick<ToolVersion, 'scope' | 'test'>): string[] {
  const start = siteOf(version.test.startUrl);
  return [...(version.scope.kind === 'site' ? [version.scope.host] : []), ...(start ? [start] : [])];
}

/**
 * Reads a learned tool's source and refuses one that pays, handles a password, sends, deletes,
 * names a host outside `hosts`, or reaches outside the page. A match in a comment or a string
 * counts: the check errs toward refusing. It stops an honest mistake, not code written to hide.
 */
export function safetyCheck(code: string, hosts: string[]): CheckResult {
  const outside = OUTSIDE_PAGE.exec(code);
  if (outside) return refuse('outside_page', outside[0]);
  for (const match of code.matchAll(ADDRESS)) {
    // An address with a value put in at run time is judged by its fixed start, which must hold the whole host.
    const [fixed = '', ...filled] = match[0].split('${');
    const host = filled.length > 0 && !HOST_ENDED.test(fixed) ? null : siteOf(fixed);
    if (!onHosts(host, hosts)) return refuse('other_host', match[0]);
  }
  for (const match of code.matchAll(BARE_ADDRESS)) {
    if (!onHosts(match[1] ?? null, hosts)) return refuse('other_host', match[0]);
  }
  const words = code
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .toLowerCase();
  for (const rule of WORD_RULES) {
    const found = rule.pattern.exec(words);
    if (found) return refuse(rule.refuses, found[0]);
  }
  return { ok: true };
}

/**
 * The browser as a learned tool gets it. The source check cannot see an address built at run time
 * or which element a ref names, so these three are refused here: leaving `hosts`, typing into a
 * password field, and clicking a button that pays.
 */
export function fence(inner: BrowserSession, hosts: string[]): BrowserSession {
  let page: Observation | undefined;
  const refused = (errorClass: Refusal, message: string): ActResult => ({ ok: false, errorClass, message });
  return {
    ...(inner.liveViewUrl ? { liveViewUrl: inner.liveViewUrl } : {}),
    observe: async () => (page = await inner.observe()),
    async act(action) {
      if (action.tool === 'navigate' && !onHosts(siteOf(action.url), hosts)) return refused('other_host', `A learned tool stays on ${hosts.join(', ')}; it may not open ${action.url}.`);
      if (action.tool === 'click' || action.tool === 'type') {
        const element = page?.elements.find((e) => e.ref === action.ref);
        if (action.tool === 'type' && element?.type === 'password') return refused('password', 'A learned tool never types a password.');
        if (action.tool === 'click' && element && PAYING.test(element.name.toLowerCase())) return refused('paying', `A learned tool never pays; it may not click "${element.name}".`);
      }
      return inner.act(action);
    },
    close: () => inner.close(),
  };
}

let loads = 0;

/**
 * A library version as a Tool. Its name, description, inputs and scope are the library's record,
 * whatever the module says of itself. Throws when the source fails the safety check or its default
 * export is not a tool. `fresh` loads a new copy of the module, so nothing carries over from an
 * earlier load.
 */
export async function loadTool(version: ToolVersion, opts: { fresh?: boolean } = {}): Promise<Tool> {
  const safe = safetyCheck(version.code, hostsOf(version));
  if (!safe.ok) throw new Error(`${version.id}: ${safe.message}`);
  const source = opts.fresh ? `${version.code}\n// load ${++loads}` : version.code;
  const module = (await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)) as { default?: Partial<Tool> };
  const made = module.default;
  if (!made || typeof made.run !== 'function') throw new Error(`${version.id}: the module's default export is not a tool (it has no run function).`);
  const run = made.run.bind(made);
  const check = typeof made.check === 'function' ? made.check.bind(made) : undefined;
  return {
    name: version.name,
    description: version.description,
    inputs: version.inputs,
    family: 'learned',
    levels: ['worker'],
    scope: version.scope,
    needsYes: false,
    answersLater: false,
    check: (args, ctx) => check?.(args, ctx) ?? { ok: true },
    async run(args, ctx): Promise<ToolResult> {
      if (!ctx.browser) return run(args, ctx);
      const here = version.scope.kind === 'site' ? null : siteOf((await ctx.browser.observe()).url);
      return run(args, { ...ctx, browser: fence(ctx.browser, here ? [here] : hostsOf(version)) });
    },
  };
}

const RUNS = 3;

/** `success` written as /pattern/flags is a regular expression; anything else must appear as written. */
function shows(success: string, page: Observation): boolean {
  const seen = `${page.url}\n${page.title}\n${page.text}`;
  const pattern = /^\/(.+)\/([a-z]*)$/s.exec(success);
  return pattern ? new RegExp(pattern[1]!, pattern[2]).test(seen) : seen.includes(success);
}

/**
 * The test of one version: `run()` opens a fresh browser from `browser` three times, goes to the
 * test's start address, runs the tool with the test's inputs, and reads the final page fresh for
 * the test's `success` text. A version that fails the safety check is not run at all.
 */
export function createToolTest(deps: { version: ToolVersion; browser: BrowserProvider; signal?: AbortSignal; now?: () => number }): ToolTest {
  const { version, browser } = deps;
  const now = deps.now ?? Date.now;
  const signal = deps.signal ?? new AbortController().signal;
  const hosts = hostsOf(version);

  async function attempt(n: number): Promise<string | null> {
    const session = await browser.open(signal, { label: `test ${version.name}` });
    try {
      const opened = await session.act({ tool: 'navigate', url: version.test.startUrl });
      if (!opened.ok) return `Could not open ${version.test.startUrl}: ${opened.message}`;
      const tool = await loadTool(version, { fresh: true });
      const ctx: ToolContext = { session: `tooltest-${version.id}-${n}` as SessionId, path: `/tooltest/${version.name}`, level: 'worker', signal, browser: session };
      const checked = tool.check(version.test.inputs, ctx);
      if (!checked.ok) return `The tool refused the test's inputs: ${checked.message}`;
      const result = await tool.run(version.test.inputs, ctx);
      if (result.kind !== 'ok') return `The tool answered ${result.kind}${result.kind === 'error' ? ` (${result.errorClass}): ${result.message}` : ''}.`;
      const page = await session.observe();
      if (!onHosts(siteOf(page.url), hosts)) return `The tool ended on another site: ${page.url}`;
      return shows(version.test.success, page) ? null : `"${version.test.success}" is not on the final page (${page.url}).`;
    } finally {
      await session.close().catch(() => undefined);
    }
  }

  return {
    version,
    safetyCheck: (code) => safetyCheck(code, hosts),
    async run() {
      const safe = safetyCheck(version.code, hosts);
      if (!safe.ok) return [{ n: 1, passed: false, detail: safe.message, ms: 0 }];
      const runs: ToolTestRun[] = [];
      for (let n = 1; n <= RUNS; n++) {
        const started = now();
        const failure = await attempt(n).catch((err: unknown) => (err instanceof Error ? err.message : String(err)));
        runs.push({ n, passed: failure === null, detail: failure ?? 'passed', ms: now() - started });
      }
      return runs;
    },
    verdict: (runs) => (runs.length === RUNS && runs.every((run) => run.passed) ? 'pass' : 'fail'),
  };
}
