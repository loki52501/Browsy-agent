// CAPTCHAs: the worker's one captcha tool asks Notte's solver; when it cannot solve one, it hands the
// page to the person, who gets a live link to the browser in their own chat (never in the event log),
// and returns once they reply.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { BrowsyAgent } from '../src/agent/agent.ts';
import { notteSessionApi } from '../src/browser/notte.ts';
import type { BrowserProvider, BrowserSession, SessionId, Task, TaskId, ToolContext } from '../src/contracts.ts';
import { createRunner } from '../src/runner.ts';
import { openStore } from '../src/store.ts';
import { captchaTools } from '../src/tools/captcha.ts';
import { youTools } from '../src/tools/you.ts';
import { call, navigateTool, outputs, say, scripted, spec } from './agentKit.ts';

// Built when the test runs, so no literal shaped like a Notte link is in the repo.
const LINK = ['https://', 'console.', 'notte', '.cc/static/viewer?ws=w&jwt=j'].join('');
const [captcha] = captchaTools();
const ctxWith = (browser?: Partial<BrowserSession>): ToolContext => ({ session: 's' as SessionId, path: '/w', level: 'worker', signal: new AbortController().signal, ...(browser ? { browser: browser as BrowserSession } : {}) });

test('the captcha tool: solved, it says go on; not solved, it hands the page to the person', async () => {
  const solved = await captcha!.run({}, ctxWith({ solveCaptcha: async () => ({ solved: true, message: 'CAPTCHA solved', code: 'captcha_solved' }) }));
  assert.deepEqual(solved, { kind: 'ok', output: 'The human check is done. Read the page and go on.' });
  assert.doesNotMatch(captcha!.description, /notte|solve_captcha|hand_over|link/i, 'the agent is not told how it works');
  const failed = await captcha!.run({}, ctxWith({ solveCaptcha: async () => ({ solved: false, message: 'unsupported', code: 'captcha_failed' }) }));
  assert.equal(failed.kind, 'needs_you');
  assert.match(failed.kind === 'needs_you' ? failed.question : '', /could not get past.*live link/);
  const none = await captcha!.run({}, ctxWith({}));
  assert.equal(none.kind, 'needs_you', 'a browser with no solver goes straight to the person');
});

test("Notte's solver is asked again while a solve runs, and the live link is fetched fresh", async (t) => {
  const asked: unknown[] = [];
  let polls = 0;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
    const reply = (v: unknown) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(v));
    if (req.url === '/sessions/s-1/page/execute') {
      asked.push(body);
      return reply(++polls < 3 ? { success: false, message: 'solving', captcha: { state: 'solving', retry_after_ms: 10 } } : { success: true, message: 'CAPTCHA solved', code: 'captcha_solved', captcha: { state: 'solved' } });
    }
    if (req.url === '/sessions/s-1') return reply({ session_id: 's-1', viewer_url: LINK });
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const api = notteSessionApi({ apiKey: 'k', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, sessionId: 's-1' });
  assert.deepEqual(await api.solveCaptcha('hcaptcha'), { solved: true, message: 'CAPTCHA solved', code: 'captcha_solved' });
  assert.equal(asked.length, 3, 'asked again while the solve ran');
  assert.deepEqual(asked[0], { type: 'captcha_solve', captcha_type: 'hcaptcha' });
  assert.equal(await api.liveLink(), LINK);
});

test('a hand-over sends the person a live link to the browser in their chat, and the event log never holds it', async () => {
  const store = openStore({ defaults: { lead: { endpoint: 'fake', model: 'm' }, judge: { endpoint: 'fake', model: 'm' } } });
  const provider: BrowserProvider = {
    name: 'notte',
    async open() {
      return {
        sessionId: 's-1',
        async observe() {
          return { url: 'https://shop.test/', title: 'Shop', text: 'Verify you are human', elements: [], fp: 'a', tabCount: 1, scrollY: 0 };
        },
        async act() {
          return { ok: true };
        },
        async close() {},
        solveCaptcha: async () => ({ solved: false, message: 'unsupported challenge', code: 'captcha_failed' }),
        liveLink: async () => LINK,
      };
    },
  };
  const sent: Array<{ task: TaskId; link: string }> = [];
  const worker = new BrowsyAgent(
    spec({
      model: scripted([() => call('navigate', { url: 'https://shop.test/' }), () => call('captcha', {}), (req) => say(`after: ${outputs(req).at(-1)}`)]),
      tools: [navigateTool(), ...captchaTools(), ...youTools()],
    }),
  );
  const runner = createRunner({ store, browser: provider, agent: () => worker, tellPrivately: async (task: Task, text: string) => void sent.push({ task: task.id, link: /https:\S+/.exec(text)?.[0] ?? '' }) });
  store.append({ type: 'task.created', taskId: 't1' as TaskId, title: 'Shop', request: 'look', channel: { kind: 'telegram', chatId: 1 }, model: { endpoint: 'fake', model: 'm' } });
  runner.start('t1' as TaskId);
  for (let i = 0; i < 200 && sent.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(sent, [{ task: 't1', link: LINK }]);
  assert.equal(store.state().tasks.get('t1' as TaskId)?.status, 'waiting_user');
  assert.ok(!JSON.stringify(store.events()).includes('notte.cc'), 'the link is not in the event log');
  // The person did the check and replies: the tool returns and the worker goes on.
  runner.deliver('t1' as TaskId, 'done');
  await runner.idle();
  assert.deepEqual([store.state().tasks.get('t1' as TaskId)?.status, store.state().tasks.get('t1' as TaskId)?.answer], ['done', 'after: The person replied: done']);
});

test("when Notte's auto-detection finds no challenge, each type it solves is tried in turn until one solves", async () => {
  const { serve } = await import('./serviceFakes.ts');
  const { notteSessionApi } = await import('../src/browser/notte.ts');
  const asked: (string | undefined)[] = [];
  let polls = 0;
  const notte = await serve((url, body) => {
    if (!url.endsWith('/page/execute')) return undefined;
    asked.push(body.captcha_type);
    if (body.captcha_type === undefined) return { success: false, message: 'No supported CAPTCHA challenge detected', code: 'captcha_not_found' };
    if (body.captcha_type !== 'cloudflare') return { success: false, message: 'failed', code: 'captcha_failed', captcha: { state: 'failed' } };
    return ++polls < 2 ? { success: false, message: 'CAPTCHA solving in progress', code: 'captcha_in_progress', captcha: { state: 'solving', retry_after_ms: 1 } } : { success: true, message: 'solved' };
  });
  try {
    const api = notteSessionApi({ apiKey: ['not', 'a', 'key'].join('-'), baseUrl: notte.base, sessionId: 's1', waitMs: 20_000 });
    const result = await api.solveCaptcha();
    assert.equal(result.solved, true);
    assert.deepEqual(asked, [undefined, 'press&hold', 'cloudflare', 'cloudflare']);
  } finally {
    await notte.close();
  }
});
