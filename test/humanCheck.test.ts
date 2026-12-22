// A human check is read from the page itself, in a real browser: none there means nothing is solved;
// a whole-page "Just a moment" check is waited out; a widget is solved by its kind and confirmed on the page.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { findChrome, localChrome } from '../src/browser/local.ts';
import { captchaTools } from '../src/tools/captcha.ts';
import { getPast, readCheck } from '../src/tools/humanCheck.ts';

const skip = findChrome() ? false : 'Chrome not found';
const PAGES: Record<string, string> = {
  '/plain': '<title>Film</title><h1>Avengers: Doomsday</h1><button>Review</button>',
  // Clears by itself after 1.5 s, as Cloudflare's whole-page check does.
  '/moment': '<title>Just a moment...</title><p>Verifying you are human. This may take a few seconds.</p><script>setTimeout(() => { document.title = "Sign in"; document.body.innerHTML = "<form>Sign in</form>"; }, 1500)</script>',
  // An invisible widget: nothing on the page says so; only its response field shows it is there.
  '/turnstile': '<title>Sign in</title><form><input name="username"><div class="cf-turnstile"><input type="hidden" name="cf-turnstile-response" value=""></div><button>Sign in</button></form>',
};
let server: Server;
let site = '';
let tempDir = '';
before(async () => {
  tempDir = mkdtempSync(join(tmpdir(), 'browsy-human-'));
  server = createServer((req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(PAGES[req.url ?? ''] ?? 'none'));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  site = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
  server?.close();
  rmSync(tempDir, { recursive: true, force: true });
});

test('captcha on a page with no human check does nothing and asks nobody', { skip }, async () => {
  const browser = await localChrome({ tempDir }).open();
  try {
    await browser.act({ tool: 'navigate', url: `${site}/plain` });
    let asked = 0;
    const withSolver = Object.assign(browser, { solveCaptcha: async () => (asked++, { solved: true, message: 'x', code: null }) });
    const [captcha] = captchaTools();
    const started = Date.now();
    const result = await captcha!.run({}, { level: 'worker', browser: withSolver } as never);
    assert.equal(result.kind, 'ok');
    assert.match(result.kind === 'ok' ? result.output : '', /there is no human check on this page/);
    assert.equal(asked, 0, 'the solver is never called when the page shows no check');
    assert.ok(Date.now() - started < 3000);
  } finally {
    await browser.close();
  }
});

test('a whole-page "Just a moment" check is waited out, not solved', { skip }, async () => {
  const browser = await localChrome({ tempDir }).open();
  try {
    await browser.act({ tool: 'navigate', url: `${site}/moment` });
    assert.equal((await readCheck(browser))?.kind, 'interstitial');
    let asked = 0;
    const past = await getPast(Object.assign(browser, { solveCaptcha: async () => (asked++, { solved: false, message: 'x', code: null }) }), { waitMs: 8000, pollMs: 300 });
    assert.deepEqual([past.passed, past.how, asked], [true, 'the whole-page check cleared by itself', 0]);
  } finally {
    await browser.close();
  }
});

test('an invisible Turnstile widget is found from the page, solved as cloudflare, and passes only once its field is filled', { skip }, async () => {
  const browser = await localChrome({ tempDir }).open();
  try {
    await browser.act({ tool: 'navigate', url: `${site}/turnstile` });
    assert.deepEqual(await readCheck(browser), { kind: 'cloudflare', solved: false, evidence: 'Cloudflare Turnstile widget' });
    const types: (string | undefined)[] = [];
    const solver = async (type?: string) => {
      types.push(type);
      await browser.act({ tool: 'run_js', code: 'document.querySelector(\'[name="cf-turnstile-response"]\').value = "token"' } as never);
      return { solved: true, message: 'CAPTCHA solved', code: 'captcha_solved' };
    };
    const past = await getPast(Object.assign(browser, { solveCaptcha: solver }));
    assert.deepEqual([past.passed, types], [true, ['cloudflare']]);
    assert.equal((await readCheck(browser))?.solved, true);

    // The solver saying yes is not enough: the page must show the check passed.
    await browser.act({ tool: 'navigate', url: `${site}/turnstile` });
    const fooled = await getPast(Object.assign(browser, { solveCaptcha: async () => ({ solved: true, message: 'CAPTCHA solved', code: 'captcha_solved' }) }));
    assert.equal(fooled.passed, false);
  } finally {
    await browser.close();
  }
});
