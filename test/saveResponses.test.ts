import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { BrowserSession, SessionId, ToolContext } from '../src/contracts.ts';
import { findChrome, localChrome } from '../src/browser/local.ts';
import { createComputers, type Owner } from '../src/computer/computers.ts';
import { createLease } from '../src/computer/lease.ts';
import { computerTools } from '../src/tools/computer.ts';
import { fakeSmol } from './smolFake.ts';

const skip = findChrome() ? false : 'Chrome not found: install Google Chrome or set BROWSY_CHROME to run the browser tests';
const IMAGE = { type: 'smolmachine' as const, reference: 'browsy-computer:latest' };
const ann: Owner = { kind: 'user', user: 'tg-1001' };

const SHOWS = { shows: [{ film: 'Dune', time: '19:30' }, { film: 'Alien', time: '21:00' }] };
const page = (other: string, password: boolean) => `<!doctype html><html><head><title>Showtimes</title></head><body>
<h1 id="h">Loading</h1>${password ? '<input type="password" value="hunter2">' : ''}
<script>
Promise.all([
  fetch('/napi/showtimes?session=sess-123').then((r) => r.json()),
  fetch('/napi/keys').then((r) => r.json()),
  fetch('${other}/napi/elsewhere').then((r) => r.json()),
]).then(([s, , e]) => { document.getElementById('h').textContent = s.shows.length + ' shows' + (e.elsewhere ? ' and elsewhere' : ''); });
</script></body></html>`;

const json = (res: import('node:http').ServerResponse, body: unknown) =>
  void res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'sid=cookie-secret-1; Path=/', 'x-private': 'header-secret-1', 'access-control-allow-origin': '*' }).end(JSON.stringify(body));

let site = '';
let other = '';
let tempDir = '';
const servers: Server[] = [];
const listen = async (server: Server, host?: string): Promise<number> => {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  return (server.address() as AddressInfo).port;
};
before(async () => {
  tempDir = mkdtempSync(join(tmpdir(), 'browsy-responses-'));
  // The other site is another host: localhost, where the site is 127.0.0.1.
  const otherPort = await listen(createServer((_req, res) => json(res, { elsewhere: true })));
  other = `http://localhost:${otherPort}`;
  const port = await listen(
    createServer((req, res) => {
      if (req.url?.startsWith('/napi/showtimes')) return json(res, SHOWS);
      if (req.url === '/napi/keys') return json(res, { auth: 'Bearer abcdefghijklmnop' });
      res.writeHead(200, { 'content-type': 'text/html' }).end(page(other, req.url === '/login'));
    }),
    '127.0.0.1',
  );
  site = `http://127.0.0.1:${port}`;
});
after(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  rmSync(tempDir, { recursive: true, force: true });
});

const tools = computerTools();
const saveResponses = tools.find((t) => t.name === 'save_responses')!;
const runScript = tools.find((t) => t.name === 'run_script')!;

const ctxOf = (browser: BrowserSession, computer: ToolContext['computer']): ToolContext => ({
  session: 's-1' as SessionId,
  path: '/w',
  level: 'worker',
  signal: new AbortController().signal,
  browser,
  ...(computer ? { computer } : {}),
});

async function onPage(path: string, fn: (browser: BrowserSession) => Promise<void>): Promise<void> {
  const browser = await localChrome({ tempDir }).open();
  try {
    await browser.act({ tool: 'navigate', url: `${site}${path}` });
    for (let i = 0; i < 50 && !/shows and elsewhere/.test((await browser.observe()).text); i++) await new Promise((r) => setTimeout(r, 100));
    assert.match((await browser.observe()).text, /2 shows and elsewhere/, 'every fetch arrived, the other site\'s too');
    await fn(browser);
  } finally {
    await browser.close();
  }
}

test("save_responses saves the page's own JSON, without its query, headers or cookies, and run_script reads it", { skip }, async () => {
  const root = mkdtempSync(join(tempDir, 'smol-'));
  const computers = createComputers({ smol: fakeSmol({ root }).smol, lease: createLease(), image: IMAGE });
  const access = computers.forRequest(ann).access;
  await onPage('/', async (browser) => {
    const saved = await saveResponses.run({ match: '/napi/' }, ctxOf(browser, access));
    assert.equal(saved.kind, 'ok', saved.kind === 'error' ? saved.message : '');
    const data = (saved as { data: { files: Array<{ name: string; url_path: string; status: number; bytes: number }>; left_out?: string[] } }).data;
    assert.deepEqual(
      data.files.map(({ name, url_path, status }) => ({ name, url_path, status })),
      [{ name: 'responses/1-napi_showtimes.json', url_path: '/napi/showtimes', status: 200 }],
      'only the page\'s own site; the other host is left out',
    );
    assert.deepEqual(data.left_out, ['/napi/keys'], 'a body holding a bearer token is not saved');
    assert.doesNotMatch(saved.kind === 'ok' ? saved.output : '', /sess-123/, 'the query is kept nowhere');
  });
  const machine = readdirSync(root)[0]!;
  const folder = join(root, machine, 'work/s-1/responses');
  assert.deepEqual(readdirSync(folder), ['1-napi_showtimes.json']);
  const text = readFileSync(join(folder, '1-napi_showtimes.json'), 'utf8');
  assert.deepEqual(JSON.parse(text), SHOWS);
  assert.doesNotMatch(text, /cookie-secret-1|header-secret-1|sess-123/);
  const read = await runScript.run(
    { language: 'python', script: 'import json, glob\nrows = [s for f in sorted(glob.glob("responses/*.json")) for s in json.load(open(f))["shows"]]\nprint(json.dumps(rows))' },
    { session: 's-1' as SessionId, path: '/w', level: 'worker', signal: new AbortController().signal, computer: access },
  );
  assert.equal(read.kind, 'ok', read.kind === 'error' ? read.message : '');
  assert.deepEqual((read as { data: unknown }).data, SHOWS.shows);
});

test('save_responses refuses while the page has a filled password field', { skip }, async () => {
  const computers = createComputers({ smol: fakeSmol({ root: mkdtempSync(join(tempDir, 'smol-')) }).smol, lease: createLease(), image: IMAGE });
  const access = computers.forRequest(ann).access;
  await onPage('/login', async (browser) => {
    const saved = await saveResponses.run({ match: '/napi/' }, ctxOf(browser, access));
    assert.equal(saved.kind, 'error');
    assert.equal(saved.kind === 'error' && saved.errorClass, 'refused');
  });
});
