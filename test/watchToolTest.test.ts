import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { Action, ActResult, BrowserProvider, BrowserSession, Observation, SessionId, ToolContext, ToolVersion, ToolVersionId } from '../src/contracts.ts';
import { findChrome, localChrome } from '../src/browser/local.ts';
import { createToolTest, loadTool, safetyCheck } from '../src/watch/toolTest.ts';
import { startSite } from './site.ts';

const skip = findChrome() ? false : 'Chrome not found: install Google Chrome or set BROWSY_CHROME to run the browser tests';

let site: Awaited<ReturnType<typeof startSite>>;
let tempDir = '';
before(async () => {
  site = await startSite();
  tempDir = mkdtempSync(join(tmpdir(), 'browsy-tooltest-'));
});
after(async () => {
  await site.close();
  rmSync(tempDir, { recursive: true, force: true });
});

/** A learned tool for the test shop: type into the Search box and submit. */
const SEARCH_TOOL = `
const find = (page, role, name) => page.elements.find((e) => e.role === role && e.name === name);
export default {
  check(args) {
    return typeof args.q === 'string' ? { ok: true } : { ok: false, message: 'q is the text to search for' };
  },
  async run(args, ctx) {
    const box = find(await ctx.browser.observe(), 'textbox', 'Search');
    if (!box) return { kind: 'error', errorClass: 'not_found', message: 'There is no Search box.' };
    const typed = await ctx.browser.act({ tool: 'type', ref: box.ref, text: args.q, submit: true });
    if (!typed.ok) return { kind: 'error', errorClass: typed.errorClass, message: typed.message };
    return { kind: 'ok', output: 'Searched for ' + args.q };
  },
};
`;

const version = (over: Partial<ToolVersion> = {}): ToolVersion => ({
  id: 'shop_search@1' as ToolVersionId,
  name: 'shop_search',
  version: 1,
  scope: { kind: 'site', host: '127.0.0.1' },
  description: 'Searches the test shop.',
  inputs: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
  code: SEARCH_TOOL,
  test: { startUrl: `${site.url}/`, inputs: { q: 'red shoes' }, success: 'You searched for: red shoes' },
  status: 'draft',
  score: { uses: 0, passed: 0 },
  on: false,
  from: {},
  createdAt: 0,
  ...over,
});

/** Local Chrome, counting the browsers opened and closed; `breakRun` makes typing fail in that browser. */
function countingChrome(breakRun?: number): { provider: BrowserProvider; opened: () => number; closed: () => number } {
  const chrome = localChrome({ tempDir });
  let opened = 0;
  let closed = 0;
  return {
    opened: () => opened,
    closed: () => closed,
    provider: {
      name: 'counting-chrome',
      async open(signal, opts) {
        const n = ++opened;
        const session = await chrome.open(signal, opts);
        return {
          observe: () => session.observe(),
          act: async (action) => (n === breakRun && action.tool === 'type' ? { ok: false, errorClass: 'stale_ref', message: 'The element is gone.' } : session.act(action)),
          close: async () => {
            closed++;
            await session.close();
          },
        };
      },
    },
  };
}

test('a tool test passes when all three runs pass, each in its own fresh browser', { skip }, async () => {
  const chrome = countingChrome();
  const toolTest = createToolTest({ version: version(), browser: chrome.provider });
  const runs = await toolTest.run();
  assert.deepEqual(runs.map((r) => [r.n, r.passed, r.detail]), [[1, true, 'passed'], [2, true, 'passed'], [3, true, 'passed']]);
  assert.equal(toolTest.verdict(runs), 'pass');
  assert.equal(chrome.opened(), 3);
  assert.equal(chrome.closed(), 3);
});

test('a tool test fails when two of three runs pass', { skip }, async () => {
  const chrome = countingChrome(2);
  const toolTest = createToolTest({ version: version(), browser: chrome.provider });
  const runs = await toolTest.run();
  assert.deepEqual(runs.map((r) => r.passed), [true, false, true]);
  assert.match(runs[1]!.detail, /stale_ref/);
  assert.equal(toolTest.verdict(runs), 'fail');
  assert.equal(chrome.closed(), 3, 'the browser of a failed run is closed too');
});

test('a tool test fails when the tool runs but the page does not show the success text', { skip }, async () => {
  const chrome = countingChrome();
  const toolTest = createToolTest({ version: version({ test: { startUrl: `${site.url}/`, inputs: { q: 'red shoes' }, success: 'Order confirmed' } }), browser: chrome.provider });
  const runs = await toolTest.run();
  assert.deepEqual(runs.map((r) => r.passed), [false, false, false]);
  assert.match(runs[0]!.detail, /Order confirmed/);
  assert.equal(toolTest.verdict(runs), 'fail');
});

test('verdict: only three passes out of three is a pass', () => {
  const toolTest = createToolTest({ version: version(), browser: { name: 'none', open: () => Promise.reject(new Error('not used')) } });
  const run = (n: number, passed: boolean) => ({ n, passed, detail: '', ms: 1 });
  assert.equal(toolTest.verdict([run(1, true), run(2, true), run(3, true)]), 'pass');
  assert.equal(toolTest.verdict([run(1, true), run(2, true)]), 'fail');
  assert.equal(toolTest.verdict([run(1, true), run(2, true), run(3, false)]), 'fail');
  assert.equal(toolTest.verdict([]), 'fail');
});

test('a tool that fails the safety check is never run: no browser is opened', async () => {
  let opened = 0;
  const provider: BrowserProvider = { name: 'never', open: () => (opened++, Promise.reject(new Error('must not open'))) };
  const unsafe = version({ code: `${SEARCH_TOOL}\n// then click "Pay now"` });
  const toolTest = createToolTest({ version: unsafe, browser: provider });
  const runs = await toolTest.run();
  assert.equal(opened, 0);
  assert.equal(runs.length, 1);
  assert.equal(runs[0]!.passed, false);
  assert.match(runs[0]!.detail, /\(paying\)/);
  assert.equal(toolTest.verdict(runs), 'fail');
  await assert.rejects(loadTool(unsafe), /\(paying\)/);
});

test('safety check: refuses paying, passwords, sending, deleting, other hosts and ways out of the page, read from the source', () => {
  const hosts = ['films.test'];
  const wrap = (body: string): string => `export default { async run(args, ctx) { ${body} return { kind: 'ok', output: '' }; } };`;
  const refused: Array<[string, string]> = [
    ['paying', wrap(`await click(ctx, 'button', 'Pay now');`)],
    ['paying', wrap(`await goToCheckout(ctx);`)],
    ['paying', wrap(`await type(ctx, 'Card number', args.card);`)],
    ['password', wrap(`await type(ctx, 'Password', args.secret);`)],
    ['password', wrap(`const userPassword = args.p;`)],
    ['sending', wrap(`await click(ctx, 'button', 'Send');`)],
    ['sending', wrap(`await sendMessage(ctx, args.text);`)],
    ['deleting', wrap(`await click(ctx, 'button', 'Delete account');`)],
    ['deleting', wrap(`await click(ctx, 'link', 'Unsubscribe');`)],
    ['deleting', wrap(`await ctx.browser.act({ tool: 'run_js', code: 'document.body.remove()' });`)],
    ['other_host', wrap(`await ctx.browser.act({ tool: 'navigate', url: 'https://elsewhere.test/films' });`)],
    ['other_host', wrap(`await ctx.browser.act({ tool: 'navigate', url: 'https://films.test.elsewhere.test/' });`)],
    ['other_host', wrap('await ctx.browser.act({ tool: "navigate", url: `https://${args.host}/films` });')],
    ['other_host', wrap('await ctx.browser.act({ tool: "navigate", url: `https://films.test${args.rest}` });')],
    ['other_host', wrap(`await ctx.browser.act({ tool: 'run_js', code: 'location = "//elsewhere.test/x"' });`)],
    ['other_host', wrap(`await ctx.browser.act({ tool: 'navigate', url: 'https://films.test' + args.rest });`)],
    ['outside_page', `import { readFileSync } from 'node:fs';\n${wrap('')}`],
    ['outside_page', wrap(`const fs = await import('node:fs');`)],
    ['outside_page', wrap(`const key = process.env.HOME;`)],
    ['outside_page', wrap(`await fetch('/api/films');`)],
    ['outside_page', wrap(`return eval(args.code);`)],
    ['outside_page', wrap(`const p = ctx.constructor.constructor('return this')();`)],
  ];
  for (const [kind, code] of refused) {
    const result = safetyCheck(code, hosts);
    assert.equal(result.ok, false, `should refuse: ${code}`);
    assert.match(result.ok ? '' : result.message, new RegExp(`\\(${kind}\\)`), code);
  }

  const allowed = [
    wrap(`await ctx.browser.act({ tool: 'navigate', url: 'https://films.test/showings' });`),
    wrap(`await ctx.browser.act({ tool: 'navigate', url: 'https://www.films.test/showings?day=' + args.day });`),
    wrap('await ctx.browser.act({ tool: "navigate", url: `https://films.test/search?q=${encodeURIComponent(args.q)}` });'),
    wrap(`await ctx.browser.act({ tool: 'type', ref: box.ref, text: args.q, submit: true });`),
    SEARCH_TOOL,
  ];
  for (const code of allowed) assert.deepEqual(safetyCheck(code, hosts), { ok: true }, code);
});

/** A browser that is only a page description and a list of what was done to it. */
function fakeBrowser(page: Partial<Observation>): { session: BrowserSession; acted: Action[] } {
  const acted: Action[] = [];
  const observation: Observation = { url: 'https://films.test/', title: 'Films', text: '', elements: [], fp: 'fp', tabCount: 1, scrollY: 0, ...page };
  return {
    acted,
    session: { observe: async () => observation, act: async (action): Promise<ActResult> => (acted.push(action), { ok: true }), close: async () => undefined },
  };
}

const ctxWith = (browser: BrowserSession): ToolContext => ({ session: 's' as SessionId, path: '/root/films', level: 'worker', signal: new AbortController().signal, browser });

test('a loaded learned tool is the library\'s record, and its browser refuses what the source check cannot see', async () => {
  const code = `
export default {
  name: 'something_else',
  async run(args, ctx) {
    const page = await ctx.browser.observe();
    const results = [];
    for (const action of args.actions) results.push(await ctx.browser.act(action));
    return { kind: 'ok', output: JSON.stringify(results.map((r) => (r.ok ? 'ok' : r.errorClass))), data: page.elements.length };
  },
};`;
  const record = version({ id: 'films_do@1' as ToolVersionId, name: 'films_do', scope: { kind: 'site', host: 'films.test' }, code, test: { startUrl: 'https://films.test/', inputs: {}, success: 'Films' } });
  const tool = await loadTool(record);
  assert.equal(tool.name, 'films_do');
  assert.equal(tool.family, 'learned');
  assert.deepEqual(tool.levels, ['worker']);
  assert.deepEqual(tool.scope, { kind: 'site', host: 'films.test' });
  assert.deepEqual(tool.check({}, { level: 'worker' }), { ok: true });

  const { session, acted } = fakeBrowser({
    elements: [
      { ref: 'e1', role: 'textbox', name: 'Secret', type: 'password' },
      { ref: 'e2', role: 'button', name: 'Pay now' },
      { ref: 'e3', role: 'button', name: 'Show times' },
      { ref: 'e4', role: 'textbox', name: 'Search', type: 'text' },
    ],
  });
  const actions: Action[] = [
    { tool: 'navigate', url: 'https://elsewhere.test/' },
    { tool: 'type', ref: 'e1', text: 'hunter' },
    { tool: 'click', ref: 'e2' },
    { tool: 'click', ref: 'e3' },
    { tool: 'type', ref: 'e4', text: 'dune' },
    { tool: 'navigate', url: 'https://films.test/dune' },
  ];
  const result = await tool.run({ actions }, ctxWith(session));
  assert.equal(result.kind, 'ok');
  assert.deepEqual(JSON.parse(result.kind === 'ok' ? result.output : '[]'), ['other_host', 'password', 'paying', 'ok', 'ok', 'ok']);
  assert.deepEqual(acted, actions.slice(3), 'the refused actions never reached the browser');
});

test('loadTool refuses a module whose default export is not a tool', async () => {
  await assert.rejects(loadTool(version({ code: 'export default { name: "x" };' })), /not a tool/);
  await assert.rejects(loadTool(version({ code: 'export const run = 1;' })), /not a tool/);
});
