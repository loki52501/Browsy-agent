import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { Observation } from '../src/contracts.ts';
import { findChrome, launchChrome, localChrome } from '../src/browser/local.ts';
import { notteBrowser } from '../src/browser/notte.ts';
import { startSite } from './site.ts';

const skip = findChrome() ? false : 'Chrome not found: install Google Chrome or set BROWSY_CHROME to run the browser tests';

let site: Awaited<ReturnType<typeof startSite>>;
let tempDir = '';
before(async () => {
  site = await startSite();
  tempDir = mkdtempSync(join(tmpdir(), 'browsy-test-'));
});
after(async () => {
  await site.close();
  rmSync(tempDir, { recursive: true, force: true });
});

const find = (page: Observation, role: string, name: string) => {
  const element = page.elements.find((e) => e.role === role && e.name === name);
  assert.ok(element, `no ${role} "${name}" in ${JSON.stringify(page.elements)}`);
  return element;
};

test('local Chrome: observe, click, type, select, submit, stale ref and run_js on a real page', { skip }, async () => {
  const session = await localChrome({ tempDir }).open();
  try {
    assert.equal(readdirSync(tempDir).length, 1, 'one temporary profile while the browser is open');
    assert.deepEqual(await session.act({ tool: 'navigate', url: site.url + '/' }), { ok: true });

    const home = await session.observe();
    assert.equal(home.title, 'Home');
    assert.match(home.text, /Welcome to the test shop/);
    assert.equal(home.tabCount, 1);
    const about = find(home, 'link', 'About us');
    assert.match(about.ref, /^e\d+$/);
    find(home, 'button', 'Go');
    assert.equal(find(home, 'combobox', 'Colour').value, 'Red');
    assert.equal(home.elements.some((e) => e.name === 'Hidden link'), false, 'invisible elements are left out');

    // A click that changes the page in place keeps refs and changes the fingerprint.
    const counter = find(home, 'button', 'Count');
    assert.deepEqual(await session.act({ tool: 'click', ref: counter.ref }), { ok: true });
    const counted = await session.observe();
    assert.equal(find(counted, 'button', 'Clicked 1 times').ref, counter.ref);
    assert.notEqual(counted.fp, home.fp);
    assert.equal((await session.observe()).fp, counted.fp, 'nothing changed, same fingerprint');

    // Typing replaces what was there; a select takes an option by its text; Enter submits.
    const box = find(counted, 'textbox', 'Search');
    assert.deepEqual(await session.act({ tool: 'type', ref: box.ref, text: 'first try' }), { ok: true });
    assert.equal(find(await session.observe(), 'textbox', 'Search').value, 'first try');
    assert.deepEqual(await session.act({ tool: 'type', ref: find(counted, 'combobox', 'Colour').ref, text: 'blue' }), { ok: true, output: 'Selected "Blue".' });
    assert.deepEqual(await session.act({ tool: 'type', ref: box.ref, text: 'hello world', submit: true }), { ok: true });
    const results = await session.observe();
    assert.match(results.url, /\/search\?q=hello\+world&colour=b$/);
    assert.match(results.text, /You searched for: hello world/);

    // A ref from a page that is gone is stale; a made-up ref is a bad argument.
    const stale = await session.act({ tool: 'click', ref: box.ref });
    assert.equal(stale.ok === false && stale.errorClass, 'stale_ref');
    const bad = await session.act({ tool: 'click', ref: 'the search box' });
    assert.equal(bad.ok === false && bad.errorClass, 'bad_args');

    // A click on a link follows it.
    assert.deepEqual(await session.act({ tool: 'click', ref: find(results, 'link', 'Home').ref }), { ok: true });
    const backHome = await session.observe();
    assert.deepEqual(await session.act({ tool: 'click', ref: find(backHome, 'link', 'About us').ref }), { ok: true });
    const aboutPage = await session.observe();
    assert.equal(new URL(aboutPage.url).pathname, '/about');
    assert.match(aboutPage.text, /About page/);

    // run_js returns JSON; statements can return; errors are js_error.
    assert.deepEqual(await session.act({ tool: 'run_js', code: 'document.title' }), { ok: true, output: '"About"' });
    assert.deepEqual(await session.act({ tool: 'run_js', code: 'const n = 2;\nreturn { n: n + 1 };' }), { ok: true, output: '{"n":3}' });
    const thrown = await session.act({ tool: 'run_js', code: 'throw new Error("nope")' });
    assert.equal(thrown.ok === false && thrown.errorClass, 'js_error');

    // Navigation failures are classified, never thrown.
    const fileUrl = await session.act({ tool: 'navigate', url: 'file:///C:/Windows/win.ini' });
    assert.equal(fileUrl.ok === false && fileUrl.errorClass, 'bad_args');
    const refused = await session.act({ tool: 'navigate', url: 'http://127.0.0.1:1/' });
    assert.equal(refused.ok === false && refused.errorClass, 'navigation');

    assert.deepEqual(await session.act({ tool: 'wait', seconds: 0 }), { ok: true });
  } finally {
    await session.close();
  }
  assert.deepEqual(readdirSync(tempDir), [], 'the temporary profile is deleted on close');
  const gone = await session.act({ tool: 'click', ref: 'e1' });
  assert.equal(gone.ok === false && gone.errorClass, 'disconnected');
});

/** A fake Notte REST API that hands out the CDP address of a real local Chrome. */
async function fakeNotte(cdpUrl: string | undefined) {
  const seen: { method: string; url: string; auth?: string; body: string }[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', auth: req.headers.authorization, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/sessions/start') res.end(JSON.stringify({ session_id: 's-1', status: 'active', cdp_url: cdpUrl, viewer_url: 'https://viewer.test/s-1' }));
      else res.end(JSON.stringify({ session_id: 's-1', status: 'closed' }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { seen, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise((r) => server.close(r)) };
}

test('notteBrowser: starts a session, drives its cdp_url, keeps its session id but never its interactive viewer link, and stops it on close', { skip }, async () => {
  const chrome = await launchChrome({ tempDir });
  const notte = await fakeNotte(chrome.cdpUrl);
  try {
    const session = await notteBrowser({ apiKey: 'nk-test', baseUrl: notte.baseUrl }).open();
    assert.equal(session.liveViewUrl, undefined, 'the viewer link gives control of the browser: it is never kept');
    assert.equal(session.sessionId, 's-1');
    await session.act({ tool: 'navigate', url: site.url + '/about' });
    assert.equal((await session.observe()).title, 'About');
    await session.close();
    assert.deepEqual(
      notte.seen.map((s) => [s.method, s.url, s.auth]),
      [
        ['POST', '/sessions/start', 'Bearer nk-test'],
        ['DELETE', '/sessions/s-1/stop', 'Bearer nk-test'],
      ],
    );
  } finally {
    await notte.close();
    await chrome.close();
  }
});

test('notteBrowser: a start response without cdp_url stops the session and says why', async () => {
  const notte = await fakeNotte(undefined);
  try {
    await assert.rejects(notteBrowser({ apiKey: 'nk-test', baseUrl: notte.baseUrl }).open(), /no cdp_url/);
    assert.deepEqual(notte.seen.map((s) => [s.method, s.url]), [['POST', '/sessions/start'], ['DELETE', '/sessions/s-1/stop']]);
  } finally {
    await notte.close();
  }
});
