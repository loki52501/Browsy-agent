import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { BrowserSession, Recipe, RecipeId, SessionId, ToolContext } from '../src/contracts.ts';
import { findChrome, localChrome } from '../src/browser/local.ts';
import { createComputers, type Owner } from '../src/computer/computers.ts';
import { createLease } from '../src/computer/lease.ts';
import { createMonitor } from '../src/monitor/index.ts';
import { createMemoryTelemetry } from '../src/monitor/store/memory.ts';
import { safetyCheck } from '../src/recipes/check.ts';
import { createReplayer } from '../src/recipes/replay.ts';
import { createRecipeTest } from '../src/recipes/test.ts';
import { computerTools } from '../src/tools/computer.ts';
import { fakeSmol } from './smolFake.ts';

const skip = findChrome() ? false : 'Chrome not found: install Google Chrome or set BROWSY_CHROME to run the browser tests';
const IMAGE = { type: 'smolmachine' as const, reference: 'browsy-computer:latest' };
const ann: Owner = { kind: 'user', user: 'tg-1001' };

/** A results page that builds its cards as you scroll, as Cleartrip does: 5 at load, 40 in all. */
const PAGE = `<!doctype html><html><head><title>Flights</title></head><body>
<h1>40 flights found</h1>
<label>Name <input id="name" type="text"></label>
<label>Secret <input id="pw" type="password" value="from-the-server"></label>
<div id="list"></div><div id="end" style="height:10px"></div>
<script>
let made = 0;
const more = () => { for (let i = 0; i < 5 && made < 40; i++, made++) { const d = document.createElement('div'); d.className = 'card'; d.style.height = '300px'; d.textContent = 'Flight ' + (made + 1) + ' at ' + String(6 + (made % 10)).padStart(2, '0') + ':00'; const b = document.createElement('button'); b.textContent = 'Book'; b.onclick = ((n) => () => { document.querySelector('h1').textContent = 'Booking flight ' + n; })(made + 1); d.appendChild(b); document.getElementById('list').appendChild(d); } };
more();
addEventListener('scroll', () => { if (innerHeight + scrollY >= document.body.scrollHeight - 50) setTimeout(more, 100); });
</script></body></html>`;

let url = '';
let close: () => Promise<void> = async () => undefined;
let tempDir = '';
before(async () => {
  const server = createServer((_req, res) => void res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  close = () => new Promise((resolve) => server.close(() => resolve()));
  tempDir = mkdtempSync(join(tmpdir(), 'browsy-computer-'));
});
after(async () => {
  await close();
  rmSync(tempDir, { recursive: true, force: true });
});

const setup = () => {
  const fake = fakeSmol({ root: mkdtempSync(join(tempDir, 'smol-')) });
  const lease = createLease();
  const computers = createComputers({ smol: fake.smol, lease, image: IMAGE });
  return { fake, lease, computers };
};
const [savePage, runScript] = computerTools();

async function withPage(fn: (browser: BrowserSession) => Promise<void>): Promise<void> {
  const browser = await localChrome({ tempDir }).open();
  try {
    await browser.act({ tool: 'navigate', url });
    await fn(browser);
  } finally {
    await browser.close();
  }
}
const ctxOf = (browser: BrowserSession | undefined, computer: ToolContext['computer'], session = 's-1'): ToolContext => ({
  session: session as SessionId,
  path: '/w',
  level: 'worker',
  signal: new AbortController().signal,
  ...(browser ? { browser } : {}),
  ...(computer ? { computer } : {}),
});

test('save_page saves the live page whole: scrolled to the end, typed values in, every password field blank', { skip }, async () => {
  const { fake, computers } = setup();
  const request = computers.forRequest(ann);
  await withPage(async (browser) => {
    const page = await browser.observe();
    const name = page.elements.find((e) => e.name.startsWith('Name'))!;
    const secret = page.elements.find((e) => e.type === 'password')!;
    await browser.act({ tool: 'type', ref: name.ref, text: 'Ann Lee' });
    await browser.act({ tool: 'type', ref: secret.ref, text: 'hunter2' });
    const saved = await savePage!.run({ name: 'Results!' }, ctxOf(browser, request.access));
    assert.equal(saved.kind, 'ok', saved.kind === 'error' ? saved.message : '');
    const computer = await request.access.get();
    const html = (await computer.getFile('/work/s-1/pages/results.html')) ?? '';
    assert.equal((html.match(/class="card"/g) ?? []).length, 40, 'every card, after scrolling to the end');
    assert.match(html, /value="Ann Lee"/, 'the page as it stands, not as it was downloaded');
    assert.doesNotMatch(html, /hunter2|from-the-server/, 'no password leaves the browser');
    assert.doesNotMatch(html, /<script/, 'scripts are left out');
    assert.equal((await browser.observe()).elements.find((e) => e.type === 'password')?.value ?? '', '(filled)', 'the live field still holds what was typed');
    const none = await savePage!.run({ name: 'first', scroll: 'none' }, ctxOf(browser, request.access));
    assert.equal(none.kind, 'ok');
    // Each Book button carries its ref, and the worker clicks the 33rd row's ref straight from the file.
    const refs = [...html.matchAll(/<button data-browsy-ref="(e\d+)">Book<\/button>/g)].map((m) => m[1]!);
    assert.equal(refs.length, 40);
    assert.equal((await browser.act({ tool: 'click', ref: refs[32]! })).ok, true);
    assert.match((await browser.observe()).text, /Booking flight 33/);
  });
  await request.close();
  assert.ok(fake.execs.some((e) => e.command.join(' ') === 'rm -rf /work/s-1'), "the session's folder is deleted when the request ends");
});

test('run_script gives back the JSON a script prints, and says plainly when it is not JSON, failed or hung', { skip }, async () => {
  const { computers } = setup();
  const access = computers.forRequest(ann).access;
  await withPage(async (browser) => {
    await savePage!.run({ name: 'results' }, ctxOf(browser, access));
  });
  const rows = await runScript!.run(
    {
      language: 'python',
      script: [
        'import json, re',
        'html = open("pages/results.html").read()',
        'rows = [{"flight": int(n), "time": t} for n, t in re.findall(r"Flight (\\d+) at (\\d\\d:\\d\\d)", html)]',
        'print(json.dumps([r for r in rows if "06:00" <= r["time"] <= "08:00"]))',
      ].join('\n'),
    },
    ctxOf(undefined, access),
  );
  assert.equal(rows.kind, 'ok', rows.kind === 'error' ? rows.message : '');
  assert.equal((rows.kind === 'ok' ? (rows.data as unknown[]) : []).length, 12, 'flights 1-3, 11-13, 21-23, 31-33');
  const text = await runScript!.run({ language: 'sh', script: 'echo hello' }, ctxOf(undefined, access));
  assert.match(text.kind === 'error' ? `${text.errorClass}: ${text.message}` : '', /^not_json: .*hello/);
  const failed = await runScript!.run({ language: 'sh', script: 'echo broken >&2; exit 3' }, ctxOf(undefined, access));
  assert.match(failed.kind === 'error' ? `${failed.errorClass}: ${failed.message}` : '', /^script_failed: .*exit 3: broken/);
  const hung = await runScript!.run({ language: 'sh', script: 'sleep 10', timeout_seconds: 1 }, ctxOf(undefined, access));
  assert.match(hung.kind === 'error' ? `${hung.errorClass}: ${hung.message}` : '', /^script_hung: The script was still running after 1 s/);
});

test('with the machine held by another task, save_page and run_script say so within 5 s and the worker reads the page instead', { skip }, async () => {
  const { lease, computers } = setup();
  const held = await lease.acquire('background');
  try {
    const access = computers.forRequest(ann).access;
    await withPage(async (browser) => {
      const started = Date.now();
      const saved = await savePage!.run({ name: 'results' }, ctxOf(browser, access));
      const waited = Date.now() - started;
      assert.match(saved.kind === 'error' ? `${saved.errorClass}: ${saved.message}` : '', /^no_computer: Your computer cannot be used now: The machine was not free within 5 s\. Another task is using it\. Read the page the ordinary way instead\./);
      assert.ok(waited >= 4500 && waited < 8000, `waited ${waited} ms`);
    });
    const ran = await runScript!.run({ language: 'sh', script: 'echo 1' }, ctxOf(undefined, computers.forRequest(ann, { waitMs: 100 }).access));
    assert.equal(ran.kind === 'error' && ran.errorClass, 'no_computer');
  } finally {
    held();
  }
});

test('smol out of reach: both tools say so; with no computer at all they say that', async () => {
  const { fake, computers } = setup();
  fake.down(true);
  const ran = await runScript!.run({ language: 'sh', script: 'echo 1' }, ctxOf(undefined, computers.forRequest(ann).access));
  assert.match(ran.kind === 'error' ? ran.message : '', /smol could not be reached.*Read the page the ordinary way/);
  const none = await runScript!.run({ language: 'sh', script: 'echo 1' }, ctxOf(undefined, undefined));
  assert.match(none.kind === 'error' ? `${none.errorClass}: ${none.message}` : '', /^no_computer: .*no computer for agents/);
});

test('each script is a span: the first 200 characters on it, the whole script in its payload', async () => {
  const store = createMemoryTelemetry();
  const monitor = await createMonitor({ env: { MONITOR: 'on' }, dataDir: mkdtempSync(join(tempDir, 'mon-')), store });
  const { computers } = setup();
  const [, run] = computerTools({ telemetry: monitor.telemetry });
  const script = `${'# padding line for a long script\n'.repeat(12)}print('[1, 2]')`;
  await monitor.telemetry.trace({ traceId: 'span-test', name: 'scripts', agent: 'worker' }, () => run!.run({ language: 'python', script }, ctxOf(undefined, computers.forRequest(ann).access)));
  await monitor.flush();
  const span = (await store.listSpans('span-test')).find((s) => s.name === 'computer run')!;
  assert.equal(String(span.attrs.command).length, 200);
  assert.deepEqual([span.attrs.exitCode, span.attrs.outputBytes, span.attrs.language], [0, 7, 'python']);
  assert.equal(typeof span.attrs.ms, 'number');
  const payload = (await store.getPayload(span.spanId)) as { input?: { script?: string } } | undefined;
  assert.equal(payload?.input?.script, script);
  await monitor.stop();
});

test('a recipe that saves the page and runs a script replays through the computer, and its test gives each run a fresh machine', { skip }, async () => {
  const { fake, computers } = setup();
  const recipe: Recipe = {
    id: 'count_cards@1' as RecipeId,
    name: 'count_cards',
    version: 1,
    scope: { kind: 'site', host: '127.0.0.1' },
    problem: 'p',
    description: 'Counts the flight cards.',
    inputs: [],
    steps: [
      { kind: 'go_to', url: { text: url } },
      { kind: 'save_file', path: 'pages/results.html' },
      { kind: 'run_script', script: 'import json\nprint(json.dumps({"cards": open("pages/results.html").read().count(\'class="card"\')}))' },
    ],
    test: { startUrl: url, inputs: {}, success: '40 flights found' },
    status: 'trial',
    score: { uses: 0, passed: 0 },
    on: true,
    from: {},
    createdAt: 0,
  };
  assert.deepEqual(safetyCheck(recipe), { ok: true });
  assert.match(String((safetyCheck({ ...recipe, steps: [{ kind: 'save_file', path: '../../etc/x' }] }) as { message?: string }).message), /bad_path/);
  await withPage(async (browser) => {
    const done = await createReplayer().replay(recipe, {}, ctxOf(browser, computers.forRequest(ann).access));
    assert.equal(done.kind, 'ok', done.kind === 'error' ? done.message : '');
    assert.match(done.kind === 'ok' ? done.output : '', /Read 1:\n\{"cards": 40\}/);
    const without = await createReplayer().replay(recipe, {}, ctxOf(browser, undefined));
    assert.match(without.kind === 'error' ? without.message : '', /Step 2 of 3 \(save the page as pages\/results\.html\) does not fit: it needs the agent's computer/);
  });
  await computers.release(ann);
  const runs = await createRecipeTest({ recipe, browser: localChrome({ tempDir }), computers }).run();
  assert.deepEqual(runs.map((r) => r.detail), ['passed', 'passed', 'passed']);
  const jobs = fake.specs.filter((s) => s.labels?.['browsy-owner']?.startsWith('job-'));
  assert.equal(jobs.length, 3, 'a fresh machine for each run');
  assert.equal([...fake.machines.values()].filter((m) => m.labels?.['browsy-owner']?.startsWith('job-')).length, 0, 'each deleted after its run');
});
