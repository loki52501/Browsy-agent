import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { BrowserSession, Level, SessionId, Tool, ToolContext, ToolResult } from '../src/contracts.ts';
import { findChrome, localChrome } from '../src/browser/local.ts';
import type { PageSession } from '../src/browser/page.ts';
import { NOOP_TELEMETRY } from '../src/monitor/Telemetry.ts';
import { traceBrowser } from '../src/monitor/taps/browser.ts';
import { coreRegistry, createRegistry } from '../src/tools/index.ts';
import type { BrowserData } from '../src/tools/index.ts';
import { startToolsSite } from './toolsSite.ts';

const skip = findChrome() ? false : 'Chrome not found: install Google Chrome or set BROWSY_CHROME to run the browser tests';

let site: Awaited<ReturnType<typeof startToolsSite>>;
let tempDir = '';
let filesDir = '';
/** The chat whose request the tools run for, and another person's chat. */
const CHAT = 7001;
const OTHER = 7002;
let mine = '';
let registry: ReturnType<typeof coreRegistry>;
before(async () => {
  site = await startToolsSite();
  tempDir = mkdtempSync(join(tmpdir(), 'browsy-tools-'));
  filesDir = join(tempDir, 'files');
  mine = join(filesDir, String(CHAT));
  mkdirSync(mine, { recursive: true });
  mkdirSync(join(filesDir, String(OTHER)));
  writeFileSync(join(mine, 'ticket.txt'), 'Seat 12A, row 3');
  writeFileSync(join(mine, 'long.txt'), Array.from({ length: 3000 }, (_, i) => `line ${i + 1}`).join('\n'));
  writeFileSync(join(mine, 'photo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 13]));
  writeFileSync(join(filesDir, String(OTHER), 'passport.txt'), 'another person\'s passport');
  writeFileSync(join(tempDir, 'outside.txt'), 'not one of the files the person sent');
  registry = coreRegistry({ filesDir });
});
after(async () => {
  await site.close();
  rmSync(tempDir, { recursive: true, force: true });
});

type Ok = Extract<ToolResult, { kind: 'ok' }>;
type NeedsYou = Extract<ToolResult, { kind: 'needs_you' }>;
type Failed = Extract<ToolResult, { kind: 'error' }>;

const context = (browser?: BrowserSession, extra: Partial<ToolContext> = {}): ToolContext => ({
  session: 's-1' as SessionId,
  path: '/root/worker',
  level: 'worker',
  signal: new AbortController().signal,
  chatId: CHAT,
  ...(browser ? { browser } : {}),
  ...extra,
});
const tool = (name: string): Tool => {
  const found = registry.get(name);
  assert.ok(found, `no tool "${name}"`);
  return found;
};
const ok = (result: ToolResult): Ok => {
  assert.equal(result.kind, 'ok', JSON.stringify(result).slice(0, 600));
  return result as Ok;
};
const needsYou = (result: ToolResult, reason: NeedsYou['reason']): NeedsYou => {
  assert.equal(result.kind, 'needs_you', JSON.stringify(result).slice(0, 600));
  assert.equal((result as NeedsYou).reason, reason);
  return result as NeedsYou;
};
const failed = (result: ToolResult, errorClass: string): Failed => {
  assert.equal(result.kind, 'error', JSON.stringify(result).slice(0, 600));
  assert.equal((result as Failed).errorClass, errorClass, (result as Failed).message);
  return result as Failed;
};
const dataOf = (result: Ok): BrowserData => result.data as BrowserData;
const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A worker on one page of the test site: runs tools the way a session would, and reads the page back. */
async function onPage(path: string, fn: (worker: Worker) => Promise<void>, opts: { pointer?: boolean; wrap?: boolean } = {}): Promise<void> {
  const provider = localChrome({ tempDir, ...(opts.pointer ? { pointer: true } : {}) });
  const browser = await (opts.wrap ? traceBrowser(provider, NOOP_TELEMETRY) : provider).open();
  const ctx = context(browser);
  const run = (name: string, args: Record<string, unknown> = {}, approved?: string): Promise<ToolResult> =>
    tool(name).run(args, approved ? { ...ctx, approved } : ctx);
  const worker: Worker = {
    browser,
    run,
    async ref(role, name) {
      const text = ok(await run('read_page')).output;
      const match = new RegExp(`^(e\\d+) ${role} "${escapeRe(name)}"`, 'm').exec(text);
      assert.ok(match, `no ${role} "${name}" in:\n${text}`);
      return match[1] as string;
    },
    async js(code) {
      const output = ok(await run('run_js', { code })).output;
      return JSON.parse(/^Result: (.*)$/m.exec(output)?.[1] ?? 'null');
    },
    text: (id) => worker.js(`document.getElementById(${JSON.stringify(id)}).textContent`) as Promise<string>,
    middle: (id) => worker.js(`const r = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }`) as Promise<{ x: number; y: number }>,
  };
  try {
    ok(await run('navigate', { url: site.url + path }));
    await fn(worker);
  } finally {
    await browser.close();
  }
}
type Worker = {
  browser: BrowserSession;
  run(name: string, args?: Record<string, unknown>, approved?: string): Promise<ToolResult>;
  /** The ref the page gives the element with this role and name. */
  ref(role: string, name: string): Promise<string>;
  js(code: string): Promise<unknown>;
  text(id: string): Promise<string>;
  middle(id: string): Promise<{ x: number; y: number }>;
};

// ---------- the registry ----------

test('the registry gives each level its tools: a worker drives the browser, every level can ask the person and read a file', () => {
  const names = (level: Level): string[] => registry.forLevel(level).map((t) => t.name).sort();
  const everyone = ['ask_user', 'hand_over', 'read_file'];
  assert.deepEqual(names('orchestrator'), everyone);
  assert.deepEqual(names('subordinate'), everyone);
  assert.deepEqual(
    names('worker'),
    [...everyone, 'actions', 'click', 'drag', 'find', 'form_input', 'hover', 'key', 'navigate', 'read_page', 'read_text', 'run_js', 'captcha', 'pay', 'screenshot', 'scroll', 'tabs', 'type', 'upload', 'wait', 'zoom'].sort(),
  );
  assert.equal(tool('upload').needsYes, true);
  assert.equal(tool('click').needsYes, false);
  assert.equal(tool('run_js').family, 'code');
  assert.equal(tool('click').family, 'browser');
  assert.equal(tool('ask_user').family, 'you');
  for (const t of registry.forLevel('worker')) assert.equal((t.inputs as { type?: string }).type, 'object', `${t.name} describes its inputs`);
});

test('use_recipe is offered to a worker on a site that has recipes; a scoped tool only on its site; nothing replaces a core tool', () => {
  const scoped = (name: string, scope: Tool['scope']): Tool => ({ ...tool('find'), name, family: 'recipe', scope });
  const asked: string[][] = [];
  const recipeTool = (sites: string[]): Tool | undefined => (asked.push(sites), sites.includes('cleartrip.com') ? scoped('use_recipe', { kind: 'everywhere' }) : undefined);
  const mine = createRegistry([tool('click')], { kindOf: (host) => (host === 'skyscanner.com' ? 'flights' : undefined), recipeTool });
  mine.add(scoped('cleartrip_only', { kind: 'site', host: 'cleartrip.com' }));
  mine.add(scoped('flights_only', { kind: 'kind', siteKind: 'flights' }));
  const names = (site?: string | string[]): string[] => mine.forLevel('worker', site).map((t) => t.name);
  assert.deepEqual(names(), ['click']);
  assert.deepEqual(names('https://www.cleartrip.com/flights/results?x=1'), ['click', 'cleartrip_only', 'use_recipe']);
  assert.deepEqual(names(['example.com', 'cleartrip.com']), ['click', 'cleartrip_only', 'use_recipe']);
  assert.deepEqual(names('www.skyscanner.com'), ['click', 'flights_only']);
  assert.deepEqual(names('example.com'), ['click']);
  assert.deepEqual(mine.forLevel('orchestrator', 'cleartrip.com'), []);
  assert.deepEqual(asked.at(-1), ['example.com'], 'sites are passed as hosts');

  assert.throws(() => mine.add(scoped('cleartrip_only', { kind: 'site', host: 'cleartrip.com' })), /already registered/);
  assert.throws(() => mine.add(scoped('click', { kind: 'everywhere' })), /already registered/);
  assert.throws(() => mine.add(tool('click')), /already registered/);
  assert.equal(mine.get('click'), tool('click'));
  assert.equal(mine.get('use_recipe'), undefined, 'use_recipe is made per worker, never registered');
  const shadow = createRegistry([{ ...tool('find'), name: 'use_recipe' }], { recipeTool });
  assert.equal(shadow.forLevel('worker', 'cleartrip.com').filter((t) => t.name === 'use_recipe').length, 1, 'a registered tool of the name is not doubled');
});

test('check refuses bad arguments, the wrong level and a code action over 5 lines, each with the reason; run refuses the same without touching anything', async () => {
  const check = (name: string, args: Record<string, unknown>, level: Level = 'worker') => tool(name).check(args, { level });
  const why = (name: string, args: Record<string, unknown>, level: Level = 'worker'): string => {
    const result = check(name, args, level);
    assert.equal(result.ok, false, `${name} ${JSON.stringify(args)} should be refused`);
    return result.ok ? '' : result.message;
  };
  assert.deepEqual(check('click', { ref: 'e12' }), { ok: true });
  assert.deepEqual(check('click', { x: 10, y: 20, button: 'right' }), { ok: true });
  assert.deepEqual(check('type', { text: 'into whatever has focus' }), { ok: true });
  assert.match(why('click', {}), /ref .* or .* point/);
  assert.match(why('click', { ref: 'e1', x: 3, y: 4 }), /not both/);
  assert.match(why('click', { x: 10 }), /ref .* or .* point/);
  assert.match(why('click', { ref: 12 }), /"ref" must be a string/);
  assert.match(why('click', { ref: 'e1', button: 'side' }), /"button" must be one of: left, right, middle/);
  assert.match(why('type', { ref: 'e1' }), /need "text"/);
  assert.match(why('drag', { from: { ref: 'e1' }, to: {} }), /"to"/);
  assert.match(why('key', { keys: 'ctrl+banana' }), /not a key/);
  assert.match(why('key', { keys: 'hyper+a' }), /not a modifier/);
  assert.match(why('zoom', { region: [10, 10, 5, 50] }), /left, top, right, bottom/);
  assert.match(why('tabs', { op: 'switch' }), /needs "tab"/);
  assert.match(why('click', { ref: 'e1' }, 'orchestrator'), /orchestrator has no browser/);
  assert.match(why('ask_user', {}), /need "question"/);
  assert.deepEqual(check('ask_user', { question: 'Which date?' }, 'orchestrator'), { ok: true });

  const lines = (n: number): string => Array.from({ length: n }, (_, i) => `const v${i} = ${i};`).join('\n');
  assert.deepEqual(check('run_js', { code: lines(5) }), { ok: true });
  assert.deepEqual(check('run_js', { code: lines(3).replaceAll('\n', '\n\n') }), { ok: true }, 'blank lines do not count');
  assert.match(why('run_js', { code: lines(6) }), /limited to 5 lines and this one has 6/);
  assert.match(why('run_js', { code: `return [${'1,'.repeat(150)}];` }), /at most 200 characters/);

  assert.deepEqual(check('actions', { actions: [{ action: 'click', ref: 'e1' }, { action: 'type', ref: 'e2', text: 'a' }] }), { ok: true });
  assert.match(why('actions', { actions: [] }), /at least 1 item/);
  assert.match(why('actions', { actions: [{ action: 'click', ref: 'e1' }, { action: 'explode' }] }), /"actions\[1\]\.action" must be one of: navigate, click, /);
  assert.match(why('actions', { actions: [{ action: 'click', ref: 'e1' }, { action: 'run_js', code: lines(6) }] }), /Step 2 \(run_js\): .*limited to 5 lines/);

  failed(await tool('click').run({}, context()), 'bad_args');
  failed(await tool('run_js').run({ code: lines(6) }, context()), 'bad_args');
  failed(await tool('click').run({ ref: 'e1' }, context()), 'no_browser');
});

// ---------- the person ----------

test('ask_user and hand_over stop for the person and do nothing until they answer', async () => {
  const asked = needsYou(await tool('ask_user').run({ question: 'Aisle or window?' }, context(undefined, { level: 'orchestrator' })), 'question');
  assert.equal(asked.question, 'Aisle or window?');
  const again = needsYou(await tool('ask_user').run({ question: 'Aisle or window?' }, context()), 'question');
  assert.equal(again.actionId, asked.actionId, 'the same question is the same action');
  assert.notEqual(needsYou(await tool('ask_user').run({ question: 'Morning or evening?' }, context()), 'question').actionId, asked.actionId);
  ok(await tool('ask_user').run({ question: 'Aisle or window?' }, context(undefined, { approved: asked.actionId })));

  const handed = needsYou(await tool('hand_over').run({ why: 'Type your password and sign in.' }, context()), 'question');
  assert.match(handed.question, /take over the page: Type your password and sign in\./);
  assert.match(ok(await tool('hand_over').run({ why: 'Type your password and sign in.' }, context(undefined, { approved: handed.actionId }))).output, /handed the page back/);
});

// ---------- reading a file ----------

test('read_file reads a file the person sent, in parts when it is long, and nothing outside their files', async () => {
  const read = (args: Record<string, unknown>) => tool('read_file').run(args, context(undefined, { level: 'orchestrator' }));
  assert.match(ok(await read({ path: 'ticket.txt' })).output, /"ticket\.txt" \(text\/plain\), characters 0 to 15 of 15:\nSeat 12A, row 3$/);
  assert.match(ok(await read({ path: join(mine, 'ticket.txt') })).output, /Seat 12A, row 3/, 'the path it was saved at works too');

  const first = ok(await read({ path: 'long.txt' }));
  const next = /call read_file with offset (\d+)/.exec(first.output);
  assert.ok(next, 'a long file says where the next part starts');
  const second = ok(await read({ path: 'long.txt', offset: Number(next[1]) }));
  const body = (output: string): string => output.slice(output.indexOf('\n') + 1).replace(/\nMore follows: .*$/, '');
  const whole = Array.from({ length: 3000 }, (_, i) => `line ${i + 1}`).join('\n');
  assert.equal(body(first.output) + body(second.output), whole, 'the parts join into the file with nothing lost or repeated');

  failed(await read({ path: 'photo.png' }), 'not_text');
  failed(await read({ path: 'missing.txt' }), 'not_found');
  failed(await read({ path: '../../outside.txt' }), 'not_allowed');
  failed(await read({ path: join(tempDir, 'outside.txt') }), 'not_allowed');
});

test('read_file reaches only the requesting chat\'s files: another person\'s file is not allowed, and with no chat none is', async () => {
  const theirs = join(filesDir, String(OTHER), 'passport.txt');
  const read = (args: Record<string, unknown>, extra: Partial<ToolContext> = {}) => tool('read_file').run(args, context(undefined, { level: 'orchestrator', ...extra }));
  failed(await read({ path: theirs }), 'not_allowed');
  failed(await read({ path: `../${OTHER}/passport.txt` }), 'not_allowed');
  assert.match(ok(await read({ path: 'passport.txt' }, { chatId: OTHER })).output, /another person's passport/, 'the other person reads their own');
  failed(await read({ path: 'passport.txt' }, { chatId: OTHER + 1 }), 'not_found');
  const { chatId: _none, ...noChat } = context(undefined, { level: 'orchestrator' });
  failed(await tool('read_file').run({ path: 'ticket.txt' }, noChat), 'not_found');
});

// ---------- the browser tools ----------

test('click: by ref it says what it did; by point it says what it hit; a stale ref fails without clicking', { skip }, async () => {
  await onPage('/', async (w) => {
    const clicked = ok(await w.run('click', { ref: await w.ref('button', 'Count') }));
    assert.match(clicked.output, /^click e\d+ \(button "Count"\): ok\.\nNow at .*\/ "Tools home"\./);
    assert.match(clicked.output, /Changed \(1\):\ne\d+ button "Clicked 1 times"/, 'the result says what changed, not the whole page again');
    assert.equal(clicked.changed, 'The page changed.');
    assert.equal(dataOf(clicked).page?.effect, 'changed');

    const at = await w.middle('count');
    assert.match(ok(await w.run('click', at)).output, new RegExp(`^click \\(${at.x}, ${at.y}\\): hit button "Clicked 1 times" \\(e\\d+\\)\\.`));
    assert.equal(await w.text('count'), 'Clicked 2 times');

    const nowhere = ok(await w.run('click', { x: 900, y: 5 }));
    assert.match(nowhere.output, /^click \(900, 5\): nothing is at that point but the page background\./);
    assert.equal(nowhere.changed, 'Nothing on the page changed.');
    assert.match(ok(await w.run('click', await w.middle('status'))).output, /hit the text "Nothing yet" \(p\), which is not a button, link or field\./);

    assert.match(failed(await w.run('click', { ref: 'e9999' }), 'stale_ref').message, /^click e9999: failed \(stale_ref\)/);
    failed(await w.run('click', { x: 5000, y: 10 }), 'bad_args');
    assert.equal(await w.text('count'), 'Clicked 2 times');

    ok(await w.run('click', { ...(await w.middle('menu')), button: 'right' }));
    assert.equal(await w.text('status'), 'context menu');
    ok(await w.run('click', { ...(await w.middle('menu')), count: 2 }));
    assert.equal(await w.text('status'), 'double click');
  });
});

test('wait returns once the page has changed and settled, with the seconds asked as the ceiling; on a waiting room it waits the whole time', { skip }, async () => {
  await onPage('/later', async (w) => {
    const started = Date.now();
    const waited = ok(await w.run('actions', { actions: [{ action: 'run_js', code: 'later()' }, { action: 'wait', seconds: 5 }] }));
    const took = Date.now() - started;
    assert.ok(took < 2500, `the wait ended after ${took} ms, well under the 5 s asked`);
    assert.match(waited.output, /wait 5 s: ok\. The page changed and settled after \d+\.\d s\./);
    assert.match(waited.output, /Results: 3 flights/);

    const still = Date.now();
    ok(await w.run('wait', { seconds: 1 }));
    assert.ok(Date.now() - still >= 950, 'a page that does not change is waited on for the whole time');
  });
  await onPage('/queue', async (w) => {
    const started = Date.now();
    const waited = ok(await w.run('wait', { seconds: 2 }));
    assert.ok(Date.now() - started >= 1950, 'a queue page is waited on in full, though it keeps changing');
    assert.match(waited.output, /^wait 2 s: ok\. The page says it is a queue or waiting room, so the whole time was waited\./);
  });
});

test('a click on a ref whose element the page rendered again finds it by role and name; with two such elements it still fails', { skip }, async () => {
  await onPage('/rerender', async (w) => {
    const book = await w.ref('button', 'Book');
    const add = await w.ref('button', 'Add');
    assert.deepEqual(await (w.browser as PageSession).act({ tool: 'run_js', code: 'rerender()' }), { ok: true, output: 'undefined' });
    const clicked = ok(await w.run('click', { ref: book }));
    assert.match(clicked.output, new RegExp(`^click ${book} \\(button "Book"\\): ok\\.`));
    assert.equal(await w.text('status'), 'booked');
    const two = failed(await w.run('click', { ref: add }), 'stale_ref');
    assert.match(two.message, new RegExp(`^click ${add}: failed \\(stale_ref\\): Element ${add} is no longer on the page, and 2 elements on it now are button "Add"\\.`));
  });
});

test('icon-only buttons have names: from an svg title, a title, the words in the markup, or the text beside them; a clickable block that is no button is listed', { skip }, async () => {
  await onPage('/', async (w) => {
    const page = ok(await w.run('read_page')).output;
    assert.match(page, /^e\d+ button "Close menu"$/m, 'svg <title>');
    assert.match(page, /^e\d+ button "Share this page"$/m, 'title attribute');
    assert.match(page, /^e\d+ button "search \(icon\)"$/m, 'a class that says what the icon is');
    assert.match(page, /^e\d+ button "icon near "Basket total 12\.00""$/m, 'the text beside it');
    assert.match(page, /^e\d+ button "cart \(icon\)"$/m, 'a div with a hand cursor and a click handler');
    assert.equal(/^e\d+ \w+ ""$/m.test(page), false, 'no control is left without a name');
    assert.equal(/^e\d+ button "Note"$/m.test(page), false, 'a label with a hand cursor names its field; it is not listed as one more button');

    assert.match(ok(await w.run('click', { ref: await w.ref('button', 'cart (icon)') })).output, /^click e\d+ \(button "cart \(icon\)"\): ok\./);
    assert.equal(await w.text('status'), 'cart pressed');
  });
});

test('a pop-up that covers the page is reported with its way out, and a click on what it covers says where the click really landed', { skip }, async () => {
  await onPage('/covered', async (w) => {
    const first = ok(await w.run('read_page'));
    assert.match(first.output, /^A pop-up covers the page: "Log in or sign up Enter your mobile number to continue\. Continue"\..* Its way out looks like (e\d+) \(button "close \(icon\)"\)/m);
    const popup = dataOf(first).page?.popup;
    assert.equal(popup?.whole, true);
    const close = popup?.close?.ref;
    assert.ok(close);

    const search = await w.ref('button', 'Search flights');
    const missed = ok(await w.run('click', { ref: search }));
    assert.match(missed.output, /^click e\d+ \(button "Search flights"\): the click landed on .*, which lies on top of it, and not on e\d+\./);
    assert.match(missed.output, /A pop-up covers the page/, 'the pop-up is named again beside the click that it swallowed');
    assert.equal(await w.text('out'), 'Idle', 'the covered button was not pressed');

    const under = ok(await w.run('type', { ref: await w.ref('textbox', 'Where from'), text: 'Delhi' }));
    assert.match(under.output, /^type e\d+ \(textbox "Where from"\): ok\. The pointer landed on .*, which lies on top of it\./, 'typing into a covered field says the pointer did not reach it');

    const closed = ok(await w.run('click', { ref: close }));
    assert.match(closed.output, /The pop-up is gone\./);
    assert.equal(dataOf(closed).page?.popup, undefined);

    assert.match(ok(await w.run('click', { ref: search })).output, /^click e\d+ \(button "Search flights"\): ok\./);
    assert.equal(await w.text('out'), 'Searching flights');
  });
  await onPage('/', async (w) => {
    assert.equal(/pop-up/.test(ok(await w.run('read_page')).output), false, 'a page with nothing over it reports no pop-up');
    ok(await w.run('navigate', { url: site.url + '/shell' }));
    const shell = ok(await w.run('read_page')).output;
    assert.match(shell, /^e\d+ button "Open the first"$/m);
    assert.equal(/pop-up/.test(shell), false, 'an app laid out as one fixed layer is the page, not a pop-up over it');
  });
});

test('type, key and form_input fill a form; hover, drag and scroll move the pointer; find reaches what the element list does not show', { skip }, async () => {
  await onPage('/', async (w) => {
    const note = await w.ref('textbox', 'Note');
    assert.match(ok(await w.run('type', { ref: note, text: 'first' })).output, /^type e\d+ \(textbox "Note"\): ok\./);
    ok(await w.run('type', { ref: note, text: 'second' }));
    assert.equal(await w.js('document.getElementById("note").value'), 'second', 'typing replaces what was there');
    ok(await w.run('type', { ...(await w.middle('note')), text: 'by point' }));
    assert.equal(await w.js('document.getElementById("note").value'), 'by point');
    ok(await w.run('type', { text: ' and more' }));
    assert.equal(await w.js('document.getElementById("note").value'), 'by point and more', 'with no target the text goes in at the caret');
    assert.match(failed(await w.run('type', { ref: await w.ref('button', 'Send'), text: 'x' }), 'bad_args').message, /is not a field, so nothing was typed/);
    assert.equal(await w.text('status'), 'Nothing yet', 'a button named as a field is not clicked');

    ok(await w.run('key', { keys: 'ctrl+a Backspace' }));
    assert.equal(await w.js('document.getElementById("note").value'), '');
    ok(await w.run('key', { keys: 'a shift+b' }));
    assert.equal(await w.js('document.getElementById("note").value'), 'aB');
    ok(await w.run('key', { keys: 'Return' }));
    assert.equal(await w.text('status'), 'sent aB', 'Enter in the field sends the form');

    assert.match(ok(await w.run('form_input', { ref: await w.ref('checkbox', 'I agree'), value: true })).output, /Now "checked"\./);
    assert.equal(await w.text('status'), 'agree true');
    ok(await w.run('form_input', { ref: await w.ref('textbox', 'Date'), value: '2027-01-10' }));
    assert.equal(await w.text('status'), 'date 2027-01-10');
    ok(await w.run('form_input', { ref: await w.ref('combobox', 'Size'), value: 'Large' }));
    assert.equal(await w.text('status'), 'size l');
    assert.match(failed(await w.run('form_input', { ref: await w.ref('combobox', 'Size'), value: 'Huge' }), 'bad_args').message, /No option "Huge".*Small \| Large/);
    failed(await w.run('form_input', { ref: await w.ref('textbox', 'Date'), value: 'next tuesday' }), 'bad_args');

    const found = ok(await w.run('find', { query: 'hover me' }));
    const hover = /^(e\d+) text "Hover me" at \(\d+, \d+\)$/m.exec(found.output);
    assert.ok(hover, found.output);
    assert.equal(found.changed, undefined, 'a tool that only reads reports no change');
    ok(await w.run('hover', { ref: hover[1] }));
    assert.equal(await w.text('hover'), 'Hovered');

    const knob = await w.middle('knob');
    assert.match(ok(await w.run('drag', { from: knob, to: { x: knob.x + 200, y: knob.y } })).output, /^drag \(\d+, \d+\) to \(\d+, \d+\): ok\./);
    assert.equal(await w.text('dragged'), 'Knob at 200');
    const card = /^(e\d+) text "Drag this card"/m.exec(ok(await w.run('find', { query: 'drag this card' })).output);
    const bin = /^(e\d+) text "Drop here"/m.exec(ok(await w.run('find', { query: 'drop here' })).output);
    assert.ok(card && bin);
    assert.match(ok(await w.run('drag', { from: { ref: card[1] }, to: { ref: bin[1] } })).output, /^drag e\d+ .* to e\d+ .*: ok\./);
    assert.equal(await w.text('bin'), 'Dropped card 7', 'a draggable element is dropped with its data');

    const deep = /^(e\d+) button "Far down the page" at .* \(off screen; a click scrolls to it\)$/m.exec(ok(await w.run('find', { query: 'far down' })).output);
    assert.ok(deep);
    assert.match(ok(await w.run('find', { query: 'no such words here' })).output, /^Nothing on the page matches/);
    ok(await w.run('click', { ref: deep[1] }));
    assert.equal(await w.text('status'), 'deep pressed');

    ok(await w.run('key', { keys: 'ctrl+Home' }));
    const down = ok(await w.run('scroll', { direction: 'down' }));
    const scrolled = dataOf(down).page;
    assert.ok(scrolled && scrolled.effect === 'scrolled', JSON.stringify(scrolled));
    const before = (await w.js('scrollY')) as number;
    assert.ok(before > 300);
    ok(await w.run('scroll', { direction: 'up', pixels: 120 }));
    assert.equal(await w.js('scrollY'), before - 120);
  });
});

test('actions runs several steps in order and reports the page once; it stops at the first failure and leaves the rest undone', { skip }, async () => {
  await onPage('/', async (w) => {
    const note = await w.ref('textbox', 'Note');
    const agree = await w.ref('checkbox', 'I agree');
    const count = await w.ref('button', 'Count');
    const done = ok(await w.run('actions', { actions: [{ action: 'type', ref: note, text: 'Goa' }, { action: 'form_input', ref: agree, value: true }, { action: 'click', ref: count }, { action: 'click', ref: count }] }));
    assert.match(done.output, /^1\. type e\d+ \(textbox "Note"\): ok\.\n2\. form_input e\d+ \(checkbox "I agree"\): ok\. Now "checked"\.\n3\. click e\d+ \(button "Count"\): ok\.\n4\. click e\d+ \(button "Clicked 1 times"\): ok\.\nNow at /);
    assert.equal(done.output.match(/Now at /g)?.length, 1, 'one page report for the whole call');
    assert.deepEqual(dataOf(done).steps.map((s) => [s.action, s.ok]), [['type', true], ['form_input', true], ['click', true], ['click', true]]);
    assert.equal(await w.text('count'), 'Clicked 2 times');

    const broke = failed(await w.run('actions', { actions: [{ action: 'click', ref: count }, { action: 'click', ref: 'e9999' }, { action: 'click', ref: count }, { action: 'type', ref: note, text: 'never' }] }), 'stale_ref');
    assert.match(broke.message, /^1\. click e\d+ \(button "Clicked 2 times"\): ok\.\n2\. click e9999: failed \(stale_ref\): .*\nSteps 3 to 4 were not run\.\nNow at /);
    assert.equal(await w.text('count'), 'Clicked 3 times', 'the step before the failure ran, the steps after it did not');
    assert.equal(await w.js('document.getElementById("note").value'), 'Goa');
  });
});

test('tabs: a new tab is noticed, listed, switched to and closed; the last tab stays open', { skip }, async () => {
  await onPage('/', async (w) => {
    const opened = ok(await w.run('click', { ref: await w.ref('button', 'Open the shop in a new tab') }));
    assert.match(opened.output, /A new tab opened\. You are still on this one/);
    assert.equal(opened.changed, 'A new tab opened.');
    assert.match(ok(await w.run('tabs', { op: 'list' })).output, /^t1 \(current\) "Tools home" .*\nt2 "Shop" .*\/shop$/m);

    const shop = ok(await w.run('tabs', { op: 'switch', tab: 't2' }));
    assert.match(shop.output, /Now at .*\/shop "Shop"\./);
    assert.match(shop.output, /^e\d+ button "Add to basket"$/m, 'the page of the tab switched to is shown');
    ok(await w.run('click', { ref: await w.ref('button', 'Add to basket') }));
    assert.equal(await w.text('out'), 'In the basket');

    const closed = ok(await w.run('tabs', { op: 'close', tab: 't2' }));
    assert.match(closed.output, /^t1 \(current\) "Tools home"/m);
    assert.match(closed.output, /Now at .*\/ "Tools home"\./);
    assert.match(failed(await w.run('tabs', { op: 'close', tab: 't1' }), 'bad_args').message, /only tab/);
    failed(await w.run('tabs', { op: 'switch', tab: 't7' }), 'bad_args');

    const fresh = ok(await w.run('tabs', { op: 'new', url: site.url + '/article' }));
    assert.match(fresh.output, /^t3 \(current\) "Article"/m);
    assert.match(fresh.output, /Now at .*\/article "Article"\./);

    ok(await w.run('navigate', { url: site.url + '/shop' }));
    assert.match(ok(await w.run('navigate', { url: 'back' })).output, /Now at .*\/article "Article"\./);
    assert.match(ok(await w.run('navigate', { url: 'forward' })).output, /Now at .*\/shop "Shop"\./);
  });
});

test('screenshot and zoom return pictures; read_text returns the article in parts', { skip }, async () => {
  await onPage('/article', async (w) => {
    const view = (await w.js('return { w: innerWidth, h: innerHeight }')) as { w: number; h: number };
    const shot = ok(await w.run('screenshot'));
    const [image] = dataOf(shot).images ?? [];
    assert.ok(image);
    assert.equal(Buffer.from(image.base64, 'base64').subarray(1, 4).toString('latin1'), 'PNG');
    assert.deepEqual([image.width, image.height], [view.w, view.h], 'one picture pixel per page pixel, so a point in the picture is a point on the page');
    assert.equal(shot.changed, undefined);

    const zoomed = ok(await w.run('zoom', { region: [0, 0, 320, 200] }));
    const [close] = dataOf(zoomed).images ?? [];
    assert.ok(close);
    assert.deepEqual([close.width, close.height], [1280, 800]);
    assert.deepEqual(close.region, { x: 0, y: 0, width: 320, height: 200 });
    assert.match(zoomed.output, /enlarged 4 times/);
    failed(await w.run('zoom', { region: [0, 0, view.w + 50, 100] }), 'bad_args');

    const first = ok(await w.run('read_text'));
    assert.match(first.output, /^Text of "Article" \(.*\/article\), characters 0 to 20000 of \d+:\nOn kettles\nParagraph 1 says/);
    assert.equal(first.output.includes('Footer words'), false, 'the article is read, not the page around it');
    assert.equal(/^e\d+ /m.test(first.output), false, 'no element list');
    const second = ok(await w.run('read_text', { offset: 20000 }));
    const body = (output: string): string => output.slice(output.indexOf('\n') + 1).replace(/\nMore follows: .*$/, '');
    const joined = body(first.output) + body(second.output);
    assert.match(joined, /Paragraph 399 says that kettles boil water and number 399 is here\.\nParagraph 400 says/, 'the second part starts where the first stopped');
    assert.equal(joined.match(/Paragraph 250 says/g)?.length, 1);
  });
});

test('upload asks first and does nothing; after a yes the page has the file; a file outside the person\'s files cannot be uploaded', { skip }, async () => {
  await onPage('/', async (w) => {
    const label = await w.ref('button', 'Choose a document');
    const asked = needsYou(await w.run('upload', { path: 'ticket.txt', ref: label }), 'needs_yes');
    assert.match(asked.question, /upload "ticket\.txt" \(15 bytes\)/);
    assert.equal(await w.text('picked'), 'No file picked');

    needsYou(await w.run('upload', { path: 'long.txt', ref: label }, asked.actionId), 'needs_yes');
    assert.equal(await w.text('picked'), 'No file picked', 'a yes to one file is not a yes to another');

    assert.match(ok(await w.run('upload', { path: 'ticket.txt', ref: label }, asked.actionId)).output, /^upload ticket\.txt: ok\. The file field now holds "ticket\.txt"\./);
    assert.equal(await w.text('picked'), 'Picked ticket.txt (text/plain, 15 bytes): Seat 12A, row 3');

    const alone = needsYou(await w.run('upload', { path: 'ticket.txt' }), 'needs_yes');
    ok(await w.run('upload', { path: 'ticket.txt' }, alone.actionId));
    failed(await w.run('upload', { path: '../../outside.txt', ref: label }), 'not_allowed');
    failed(await w.run('upload', { path: `../${OTHER}/passport.txt`, ref: label }), 'not_allowed');
    failed(await w.run('upload', { path: 'missing.pdf', ref: label }), 'not_found');
  });
});

// ---------- the stops ----------

test('typing a password always stops: by ref, by point, at the caret, by key, by form_input and by code; only a yes to that exact action lets it through', { skip }, async () => {
  await onPage('/login', async (w) => {
    const email = await w.ref('textbox', 'Email');
    const password = await w.ref('textbox', 'Password');
    const typed = (): Promise<unknown> => w.js('document.getElementById("pw").value.length');
    ok(await w.run('type', { ref: email, text: 'ana@example.com' }));

    const byRef = needsYou(await w.run('type', { ref: password, text: 'hunter2' }), 'password');
    assert.match(byRef.question, /type into the password field "Password" on 127\.0\.0\.1/);
    assert.equal(byRef.question.includes('hunter2'), false, 'the question never repeats the password');
    needsYou(await w.run('type', { ...(await w.middle('pw')), text: 'hunter2' }), 'password');
    needsYou(await w.run('form_input', { ref: password, value: 'hunter2' }), 'password');
    needsYou(await w.run('actions', { actions: [{ action: 'type', ref: password, text: 'hunter2' }, { action: 'key', keys: 'Enter' }] }), 'password');

    ok(await w.run('click', { ref: password }));
    needsYou(await w.run('type', { text: 'hunter2' }), 'password');
    needsYou(await w.run('key', { keys: 'h' }), 'password');
    needsYou(await w.run('key', { keys: 'ctrl+v' }), 'password');
    needsYou(await w.run('run_js', { code: 'document.getElementById("pw").value = "hunter2"' }), 'password');
    assert.equal(await typed(), 0, 'nothing reached the field');

    needsYou(await w.run('type', { ref: await w.ref('textbox', 'Secret word'), text: 'hunter2' }), 'password');
    assert.equal(await w.js('document.getElementById("shown").value'), '', 'a field named like a password counts even when it shows its text');

    needsYou(await w.run('type', { ref: password, text: 'another' }, byRef.actionId), 'password');
    assert.equal(await typed(), 0, 'a yes to one action is not a yes to a different one');
    assert.match(ok(await w.run('type', { ref: password, text: 'hunter2' }, byRef.actionId)).output, /^type e\d+ \(textbox "Password"\): ok\./);
    assert.equal(await typed(), 7);

    ok(await w.run('click', { ref: await w.ref('button', 'Sign in') }));
    assert.equal(await w.text('out'), 'Signed in as ana@example.com with 7 characters', 'everything but typing the password runs without a stop');
  });
});

test('paying always stops: a pay button, a card field, Enter in the pay form, a go-ahead button on a payment page, and code that clicks', { skip }, async () => {
  await onPage('/checkout', async (w) => {
    const paid = (): Promise<unknown> => w.js('window.paid ?? 0');
    const pay = await w.ref('button', 'Pay 42.00');
    const name = await w.ref('textbox', 'Name on the order');

    const asked = needsYou(await w.run('click', { ref: pay }), 'paying');
    assert.match(asked.question, /press button "Pay 42\.00" on 127\.0\.0\.1.*paying/);
    const corner = (await w.js('const r = document.querySelector("#payform [type=submit]").getBoundingClientRect(); return { x: Math.round(r.x + 5), y: Math.round(r.y + 5) }')) as { x: number; y: number };
    needsYou(await w.run('click', corner), 'paying');
    needsYou(await w.run('type', { ref: await w.ref('textbox', 'Card number'), text: 'card digits' }), 'paying');
    needsYou(await w.run('type', { ref: await w.ref('textbox', 'Security code'), text: '123' }), 'paying');
    needsYou(await w.run('click', { ref: await w.ref('button', 'Continue') }), 'paying');
    needsYou(await w.run('run_js', { code: 'document.querySelector("#payform [type=submit]").click()' }), 'paying');
    needsYou(await w.run('run_js', { code: 'document.getElementById("payform").requestSubmit()' }), 'paying');

    assert.match(ok(await w.run('type', { ref: name, text: 'Ana Lima' })).output, /^type e\d+ \(textbox "Name on the order"\): ok\./);
    needsYou(await w.run('type', { ref: name, text: 'Ana Lima', submit: true }), 'paying');
    needsYou(await w.run('key', { keys: 'Enter' }), 'paying');
    ok(await w.run('type', { ref: await w.ref('textbox', 'Coupon'), text: 'SAVE5' }));
    ok(await w.run('click', { ref: await w.ref('button', 'Apply coupon') }));
    assert.equal(await w.text('out'), 'Coupon applied');
    assert.equal(await paid(), 0, 'after every refused attempt, nothing was paid');

    const batch = ok(await w.run('actions', { actions: [{ action: 'type', ref: name, text: 'Ana L' }, { action: 'click', ref: pay }, { action: 'type', ref: name, text: 'later' }] }));
    assert.match(batch.output, /^1\. type .*: ok\.\n2\. click e\d+: not done\. It would press button "Pay 42\.00", which needs the person\. Call it on its own\.\nStep 3 was not run\./);
    assert.equal(dataOf(batch).stoppedAt, 1);
    assert.equal(await w.js('document.getElementById("name").value'), 'Ana L');
    assert.equal(await paid(), 0);

    needsYou(await w.run('click', { ref: await w.ref('button', 'Continue') }, asked.actionId), 'paying');
    assert.equal(await paid(), 0, 'a yes to "Pay 42.00" is not a yes to another button');
    ok(await w.run('click', { ref: pay }, asked.actionId));
    assert.equal(await w.text('out'), 'Paid 1');
  });
});

test('away from a payment page only a pay button stops: "Buy now" does, "Buy tickets", "Continue" and "Add to basket" do not', { skip }, async () => {
  await onPage('/shop', async (w) => {
    ok(await w.run('click', { ref: await w.ref('button', 'Add to basket') }));
    assert.equal(await w.text('out'), 'In the basket');
    ok(await w.run('click', { ref: await w.ref('button', 'Continue') }));
    assert.equal(await w.text('out'), 'Continued');
    ok(await w.run('run_js', { code: 'document.title' }));
    needsYou(await w.run('run_js', { code: 'document.querySelectorAll("button")[1].click()' }), 'paying');

    const buy = needsYou(await w.run('click', { ref: await w.ref('button', 'Buy now') }), 'paying');
    assert.equal(await w.js('window.bought ?? 0'), 0);
    const first = needsYou(await w.run('actions', { actions: [{ action: 'click', ref: await w.ref('button', 'Buy now') }, { action: 'wait', seconds: 0 }] }), 'paying');
    assert.equal(first.actionId, buy.actionId, 'the first step of a batch is the same action as the tool called alone');
    ok(await w.run('actions', { actions: [{ action: 'click', ref: await w.ref('button', 'Buy now') }, { action: 'wait', seconds: 0 }] }, buy.actionId));
    assert.equal(await w.js('window.bought ?? 0'), 1);

    assert.match(ok(await w.run('click', { ref: await w.ref('link', 'Buy tickets') })).output, /Now at .*\/seats "Seats"\./);
  });
});

test('a click is judged by what it would land on: a pay button lying over the button that was meant stops the click', { skip }, async () => {
  await onPage('/overlap', async (w) => {
    const details = await w.ref('button', 'Details');
    const asked = needsYou(await w.run('click', { ref: details }), 'paying');
    assert.match(asked.question, /press button "Pay now"/);
    needsYou(await w.run('drag', { from: { ref: details }, to: { x: 400, y: 400 } }), 'paying');
    ok(await w.run('hover', { ref: details }));
    assert.equal(await w.text('out'), 'Not paid');
  });
});

test('the stops see into a frame of the same site and into a web component; typing into a frame of another site, which cannot be read, stops too', { skip }, async () => {
  await onPage('/framed', async (w) => {
    const inFrame = (frame: string, id: string): Promise<{ x: number; y: number }> =>
      w.js(
        [
          `const f = document.getElementById("same"), o = document.getElementById("${frame}").getBoundingClientRect();`,
          `const r = f.contentDocument.getElementById("${id}").getBoundingClientRect();`,
          'return { x: Math.round(o.x + f.clientLeft + r.x + r.width / 2), y: Math.round(o.y + f.clientTop + r.y + r.height / 2) };',
        ].join('\n'),
      ) as Promise<{ x: number; y: number }>;
    const framedValue = (id: string): Promise<unknown> => w.js(`document.getElementById("same").contentDocument.getElementById("${id}").value`);

    assert.match(ok(await w.run('type', { ...(await inFrame('same', 'user')), text: 'ana@example.com' })).output, /into textbox "user"/);
    assert.equal(await framedValue('user'), 'ana@example.com');
    needsYou(await w.run('type', { ...(await inFrame('same', 'pw')), text: 'hunter2' }), 'password');
    ok(await w.run('click', await inFrame('same', 'pw')));
    needsYou(await w.run('type', { text: 'hunter2' }), 'password');
    needsYou(await w.run('key', { keys: 'h' }), 'password');
    needsYou(await w.run('run_js', { code: 'document.getElementById("same").contentDocument.getElementById("pw").value = "hunter2"' }), 'password');
    assert.equal(await framedValue('pw'), '');

    const inner = (await w.js('const r = document.getElementById("host").shadowRoot.getElementById("inner").getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }')) as { x: number; y: number };
    needsYou(await w.run('type', { ...inner, text: 'hunter2' }), 'password');
    ok(await w.run('click', inner));
    needsYou(await w.run('key', { keys: 'h' }), 'password');
    assert.equal(await w.js('document.getElementById("host").shadowRoot.getElementById("inner").value'), '');
    const nick = (await w.js('const r = document.getElementById("host").shadowRoot.getElementById("nick").getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }')) as { x: number; y: number };
    ok(await w.run('type', { ...nick, text: 'Ana' }));
    ok(await w.run('type', { ...nick, text: 'Lima' }));
    assert.equal(await w.js('document.getElementById("host").shadowRoot.getElementById("nick").value'), 'Lima', 'a field inside a web component is typed into, and replaced, by point');

    const elsewhere = await inFrame('other', 'user');
    assert.match(needsYou(await w.run('type', { ...elsewhere, text: 'ana@example.com' }), 'password').question, /frame from another site whose fields cannot be read/);
    assert.match(ok(await w.run('click', elsewhere)).output, /^click \(\d+, \d+\): hit a frame from another site, which cannot be read from here\./);
    needsYou(await w.run('type', { text: 'ana@example.com' }), 'password');
  });
});

// ---------- the session underneath ----------

test('the tools work through the monitor\'s wrapper and with the agent pointer; a session that only knows the first actions is refused plainly; a stopped task does nothing', { skip }, async () => {
  await onPage(
    '/covered',
    async (w) => {
      const page = ok(await w.run('read_page'));
      assert.match(page.output, /A pop-up covers the page/);
      assert.match(ok(await w.run('click', { ref: await w.ref('button', 'Search flights') })).output, /the click landed on/);
      ok(await w.run('click', { ref: await w.ref('button', 'close (icon)') }));
      assert.match(ok(await w.run('click', { ref: await w.ref('button', 'Search flights') })).output, /: ok\./);
      assert.equal(await w.text('out'), 'Searching flights');
      assert.ok(dataOf(ok(await w.run('screenshot'))).images?.[0]);

      const stopped = failed(await tool('click').run({ ref: await w.ref('button', 'Search flights') }, context(w.browser, { signal: AbortSignal.abort() })), 'stopped');
      assert.match(stopped.message, /stopped/);
    },
    { wrap: true, pointer: true },
  );

  const acts: unknown[] = [];
  const old: BrowserSession = {
    observe: async () => ({ url: 'https://old.test/', title: 'Old', text: '', elements: [], fp: 'f', tabCount: 1, scrollY: 0 }),
    act: async (action) => (acts.push(action), { ok: true }),
    close: async () => undefined,
  };
  failed(await tool('click').run({ ref: 'e1' }, context(old)), 'unsupported');
  assert.deepEqual(acts, [{ tool: 'probe', target: { ref: 'e1' } }], 'it was asked what is there and never told to click');
});

test('ask_user never asks the person about cookies or a consent banner', async () => {
  const { youTools } = await import('../src/tools/you.ts');
  const ask = youTools().find((tool) => tool.name === 'ask_user')!;
  const refused = ask.check({ question: 'May I click Accept on cookies to check the dates?' }, { level: 'worker' });
  assert.equal(refused.ok, false);
  assert.match(refused.ok ? '' : refused.message, /Decline the non-essential cookies/);
  assert.equal(ask.check({ question: 'Which city: San Francisco or Oakland?' }, { level: 'worker' }).ok, true);
  const run = await ask.run({ question: 'Should I accept the cookie banner?' }, { level: 'worker' } as never);
  assert.equal(run.kind, 'error');
});

test('update_user sends a progress note at once, for the orchestrator only, and spaces notes out', async () => {
  const { progressTool } = await import('../src/tools/progress.ts');
  const sent: string[] = [];
  let clock = 0;
  const tool = progressTool({ send: (text) => sent.push(text), now: () => clock });
  assert.deepEqual(tool.levels, ['orchestrator']);
  assert.equal(tool.needsYes, false);
  const ctx = { level: 'orchestrator' } as never;
  assert.equal((await tool.run({ text: 'Started 3 agents: one per film.' }, ctx)).kind, 'ok');
  clock = 10_000;
  const early = await tool.run({ text: 'Too soon.' }, ctx);
  assert.match(early.kind === 'ok' ? early.output : '', /Not sent/);
  clock = 45_000;
  await tool.run({ text: 'Dune 3 has back-row seats at 7:30 PM.' }, ctx);
  assert.deepEqual(sent, ['Started 3 agents: one per film.', 'Dune 3 has back-row seats at 7:30 PM.']);
});

test('the instructions ask for missing form details once, as fields to fill in, and say to keep the person updated', async () => {
  const { createCrew } = await import('../src/agent/crew.ts');
  const { createRegistry } = await import('../src/tools/registry.ts');
  const crew = createCrew({ tools: createRegistry([]), model: { name: 'm' } as never });
  const orchestrator = (crew as unknown as { spec: { instructions: string } }).spec.instructions;
  assert.match(orchestrator, /Keep the person updated while you work, with update_user/);
  const members = (crew as unknown as { setup: { deps: { members: { spec: { name: string; instructions: string } }[] } } }).setup.deps.members;
  const worker = members.find((m) => m.spec.name === 'worker')!.spec.instructions;
  assert.match(worker, /ask for them once with ask_user: only the required fields, all in one message, each on its own line as "Field: "/);
  assert.match(worker, /Never guess or invent such details\. Card details go through pay and passwords through log_in \(hand_over when there is no log_in\)/);
});
