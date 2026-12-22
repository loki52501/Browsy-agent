// Logging in with the person's own login from their Notte vault, through the whole service: a fake Bot
// API, a fake model provider, a fake Notte (vaults, sessions and its placeholder fill, done over CDP in
// real headless Chrome) and a small site with a login form. The login is asked for as fields, the reply
// goes to the vault and nowhere else, the message is deleted, the next login on the site asks nothing,
// and another chat never gets this chat's login.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { connectCdp } from '../src/browser/cdp.ts';
import { findChrome, launchChrome } from '../src/browser/local.ts';
import { loginQuestion, parseLogin } from '../src/channels/loginReply.ts';
import { startService } from '../src/service.ts';
import { fakeKey } from './modelFake.ts';
import { botToken, CHAT, fakeTelegram, serve, until, type Json } from './serviceFakes.ts';

const skip = findChrome() ? false : 'Chrome not found: install Google Chrome or set BROWSY_CHROME to run the service end to end';
const OTHER = CHAT + 1;
const REQUEST = 'Log in to the shop and tell me its greeting.';
const WORKER_TASK = 'Log in to the shop and report the greeting it shows.';
/** Built at run time, so no file holds them. */
const PASSWORDS = { bob: ['kettle', 'Blue', String(process.pid), '!x'].join('-'), carol: ['teapot', 'Red', String(process.pid * 7), '?y'].join('_') };
/** Notte's placeholders (notte_core/credentials), which the fill replaces with the vault's value for the page's site. */
const PLACEHOLDER: Record<string, string> = { 'cooljohnny1567': 'username', 'user@example.org': 'email', 'mycoolpassword': 'password' };

test('parseLogin reads "Field: value" lines: a username or an email, a password, a 2FA secret', () => {
  assert.deepEqual(parseLogin('Username or email: bob\nPassword: a:b c '), { username: 'bob', password: 'a:b c' });
  // Both fields typed on one line, as a person does in Telegram.
  const made = ['Pw', '2026', '-)'].join('@');
  assert.deepEqual(parseLogin(`Username or email: someone Password: ${made}`), { username: 'someone', password: made });
  assert.deepEqual(parseLogin(`username: someone password: ${made}`), { username: 'someone', password: made });
  assert.deepEqual(parseLogin('Username or email: bob@x.org\nPassword: pw\n2FA secret: JBSW Y3DP'), { email: 'bob@x.org', password: 'pw', mfaSecret: 'JBSWY3DP' });
  assert.deepEqual(parseLogin('Email: b@x.org\r\nPassword: pw'), { email: 'b@x.org', password: 'pw' });
  assert.equal(parseLogin('Password: pw'), undefined, 'no name: not a login');
  assert.equal(parseLogin('please book the 9:30 train'), undefined);
  const asked = loginQuestion('shop.test', { code: true }).split('\n');
  assert.deepEqual(asked.slice(1, 4), ['Username or email: ', 'Password: ', '2FA secret (the setup key of the authenticator app): ']);
});

/** A site whose /login form posts to /welcome, which greets a known login. */
async function loginSite() {
  const page = (title: string, body: string) => `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`;
  const server = createServer((req, res) => {
    const send = (html: string) => void res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html);
    if (req.url === '/login') {
      return send(page('Log in', `<h1>Shop login</h1><form action="/welcome" method="post">
        <label for="u">Username</label> <input id="u" name="u" type="text" autocomplete="username">
        <label for="p">Password</label> <input id="p" name="p" type="password" autocomplete="current-password">
        <button type="submit">Log in</button></form>`));
    }
    let body = '';
    req.on('data', (chunk) => (body += String(chunk)));
    req.on('end', () => {
      const form = new URLSearchParams(body);
      const user = form.get('u') ?? '';
      send(page('Welcome', PASSWORDS[user as keyof typeof PASSWORDS] === form.get('p') ? `<p>Welcome, ${user}</p>` : '<p>Wrong login</p>'));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))) };
}

/** api.notte.cc: vaults, sessions on one real Chrome, and execute's fill with vault placeholders. */
async function fakeNotte(cdpUrl: string) {
  const vaults = new Map<string, Map<string, Json>>();
  const sessions = new Map<string, string | undefined>();
  const fills: { session: string; selector: string; value: string }[] = [];
  let n = 0;
  const hostOf = (url: string) => new URL(url).hostname;
  /** Types into the page that has the field, as Notte does inside its browser. */
  async function fill(selector: string, value: string): Promise<boolean> {
    const cdp = await connectCdp(cdpUrl);
    try {
      const { targetInfos } = await cdp.send('Target.getTargets');
      for (const target of targetInfos.filter((t: Json) => t.type === 'page')) {
        const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
        const expression = `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`;
        const { result } = await cdp.send('Runtime.evaluate', { expression, returnByValue: true }, sessionId);
        if (result.value === true) return true;
      }
      return false;
    } finally {
      cdp.close();
    }
  }
  const api = await serve(async (url, body) => {
    const path = url.split('?')[0]!;
    if (path === '/vaults/create') {
      const id = `vault-${++n}`;
      vaults.set(id, new Map());
      return { name: body.name, vault_id: id, for_persona: false };
    }
    const vault = /^\/vaults\/([^/]+)(\/credentials)?$/.exec(path);
    if (vault) {
      const held = vaults.get(vault[1]!);
      if (!held) return undefined;
      if (vault[2]) {
        held.set(hostOf(String(body.url)), body.credentials as Json);
        return { status: '200' };
      }
      return { credentials: [...held].map(([host, c]) => ({ url: host, username: c.username ?? null, email: c.email ?? null })) };
    }
    if (path === '/sessions/start') {
      const id = `s-${++n}`;
      sessions.set(id, body.vault_id as string | undefined);
      return { session_id: id, status: 'active', cdp_url: cdpUrl };
    }
    const execute = /^\/sessions\/([^/]+)\/page\/execute$/.exec(path);
    if (execute && body.type === 'fill') {
      const session = execute[1]!;
      fills.push({ session, selector: String(body.selector), value: String(body.value) });
      const vaultId = sessions.get(session);
      const site = new URL(siteUrl).hostname;
      const stored = vaultId ? vaults.get(vaultId)?.get(site) : undefined;
      const field = PLACEHOLDER[String(body.value)];
      const value = field && stored?.[field] ? String(stored[field]) : String(body.value);
      const ok = await fill(String(body.selector), value);
      return { success: ok, action_executed: ok, message: `Filled input field with the value: '${String(body.value)}'` };
    }
    if (/^\/sessions\/[^/]+\/stop$/.test(path)) return { status: 'closed' };
    return undefined;
  });
  let siteUrl = '';
  return { ...api, vaults, sessions, fills, setSite: (url: string) => (siteUrl = url) };
}

/** A Chat Completions provider that plays each agent's part; every request body is kept. */
async function fakeModels(siteUrl: string) {
  const bodies: string[] = [];
  const call = (name: string, args: Json): Json => ({ content: null, tool_calls: [{ id: `call_${bodies.length}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
  const say = (content: string): Json => ({ content });
  const play = (body: Json): Json => {
    const messages = body.messages as Json[];
    const system = String(messages[0]?.content ?? '');
    const first = String(messages.find((m) => m.role === 'user')?.content ?? '');
    const results = messages.filter((m) => m.role === 'tool').map((m) => String(m.content));
    const last = results.at(-1) ?? '';
    const forced = body.tool_choice?.function?.name;
    if (forced === 'name_task') return call('name_task', { title: 'Shop login' });
    if (forced === 'split_tasks') return call('split_tasks', { tasks: [REQUEST] });
    if (system.startsWith('You check the answer')) return say('{"verdict":"pass","feedback":""}');
    const greeting = /Welcome, \w+|Wrong login/.exec(last)?.[0];
    if (first === REQUEST) {
      if (results.length === 0) return call('team', { action: 'start', agent: 'worker', name: 'shop login', task: WORKER_TASK });
      if (!greeting) return call('team', { action: 'wait' });
      return say(`The shop says: ${greeting}`);
    }
    if (first === WORKER_TASK) {
      if (results.length === 0) return call('navigate', { url: `${siteUrl}/login` });
      if (greeting) return say(greeting);
      if (last.startsWith('log_in: filled')) return call('read_text', {});
      const form = results.find((r) => r.includes('Log in')) ?? '';
      const ref = (name: string) => new RegExp(`(e\\d+) [^\\n]*"${name}"`).exec(form)?.[1] ?? 'e0';
      return call('log_in', { user_field: ref('Username'), password_field: ref('Password'), submit: ref('Log in') });
    }
    return say(`No script for: ${first}`);
  };
  const api = await serve((url, body) => {
    if (!url.endsWith('/chat/completions')) return undefined;
    bodies.push(JSON.stringify(body));
    const message = play(body);
    return { choices: [{ message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10 } };
  });
  return { ...api, bodies };
}

/** Every file under a folder, as text. */
const everything = (dir: string): string =>
  readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .map((name) => join(dir, name))
    .filter((path) => statSync(path).isFile())
    .map((path) => readFileSync(path, 'utf8'))
    .join('\n');

test('a login is asked for as fields, goes only to the person\'s vault, its message is deleted, the next login asks nothing, and another chat never gets it', { skip }, async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'browsy-login-'));
  const site = await loginSite();
  const chrome = await launchChrome();
  const notte = await fakeNotte(chrome.cdpUrl);
  notte.setSite(site.url);
  const telegram = await fakeTelegram();
  const models = await fakeModels(site.url);
  const service = await startService(
    {
      TELEGRAM_BOT_TOKEN: botToken(),
      BROWSY_TELEGRAM_BASE_URL: telegram.base,
      TELEGRAM_ALLOWED_CHAT_IDS: `${CHAT},${OTHER}`,
      OPENAI_API_KEY: fakeKey(),
      OPENAI_BASE_URL: models.base,
      BROWSY_LEAD_MODEL: 'openai:gpt-5.5',
      NOTTE_API_KEY: fakeKey(),
      BROWSY_BROWSER: 'notte',
      BROWSY_NOTTE_BASE_URL: notte.base,
      BROWSY_DATA_DIR: dataDir,
      BROWSY_PANEL_PORT: '0',
    },
    () => undefined,
  );
  let stopping: Promise<void> | undefined;
  const stop = () => (stopping ??= service.stop());
  t.after(async () => {
    await stop();
    await Promise.all([telegram.close(), models.close(), site.close(), notte.close()]);
    await chrome.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const to = (chat: number) => telegram.sentTo.filter((m) => m.chat === chat);
  const sentTo = (chat: number, pattern: RegExp) => to(chat).find((m) => pattern.test(m.text));
  const answered = (chat: number, n: number) => to(chat).filter((m) => m.text.startsWith('The shop says:')).length >= n;

  // A first request: the name question, then the task, which stops on a login question asked as fields.
  telegram.say(REQUEST);
  await until(() => to(CHAT).length === 1, 'the name question');
  telegram.say('I am Bob');
  await until(() => sentTo(CHAT, /I need its login/) !== undefined, 'the login question');
  const question = sentTo(CHAT, /I need its login/)!;
  const lines = question.text.split('\n');
  assert.ok(lines.includes('Username or email: ') && lines.includes('Password: '), question.text);
  assert.match(question.text, /^To log in to 127\.0\.0\.1 I need its login\./);

  // The reply goes into this chat's vault, keyed by the site's host, and its message is deleted.
  const reply = telegram.say(`Username or email: bob\nPassword: ${PASSWORDS.bob}`, question.messageId);
  await until(() => answered(CHAT, 1), 'the first answer');
  assert.equal(to(CHAT).at(-1)?.text, 'The shop says: Welcome, bob');
  const mine = JSON.parse(readFileSync(join(dataDir, 'vaults.json'), 'utf8'))[String(CHAT)] as string;
  assert.deepEqual(Object.fromEntries(notte.vaults.get(mine)!), { '127.0.0.1': { username: 'bob', password: PASSWORDS.bob } });
  assert.deepEqual(telegram.deleted, [{ chat: CHAT, messageId: reply }]);
  assert.ok(sentTo(CHAT, /^Login saved for 127\.0\.0\.1 in your vault\. I deleted your message with it\.$/));
  // The browser typed placeholders only; the vault gave the values inside it.
  assert.ok(notte.fills.length >= 2 && notte.fills.every((f) => Object.hasOwn(PLACEHOLDER, f.value)), JSON.stringify(notte.fills));
  assert.ok([...notte.sessions.values()].every((vault) => vault === mine));

  // A second request on the same site logs in from the vault without asking.
  const asked = to(CHAT).filter((m) => /I need its login/.test(m.text)).length;
  telegram.say(REQUEST);
  await until(() => answered(CHAT, 2), 'the second answer');
  assert.equal(to(CHAT).at(-1)?.text, 'The shop says: Welcome, bob');
  assert.equal(to(CHAT).filter((m) => /I need its login/.test(m.text)).length, asked, 'no second login question');

  // Another person on the same site has their own vault: they are asked, and get their own login in.
  // Their message cannot be deleted, and they are told so.
  telegram.control.failDelete = true;
  const sessionsBefore = new Set(notte.sessions.keys());
  telegram.say(REQUEST, undefined, OTHER);
  await until(() => to(OTHER).length === 1, 'the other name question');
  telegram.say('I am Carol', undefined, OTHER);
  await until(() => sentTo(OTHER, /I need its login/) !== undefined, 'the other login question');
  const theirs = JSON.parse(readFileSync(join(dataDir, 'vaults.json'), 'utf8'))[String(OTHER)] as string;
  assert.notEqual(theirs, mine);
  assert.ok([...notte.sessions].filter(([id]) => !sessionsBefore.has(id)).every(([, vault]) => vault === theirs), 'their browser carries only their vault');
  telegram.say(`Username: carol\nPassword: ${PASSWORDS.carol}`, sentTo(OTHER, /I need its login/)!.messageId, OTHER);
  await until(() => answered(OTHER, 1), 'the other answer');
  assert.equal(to(OTHER).at(-1)?.text, 'The shop says: Welcome, carol');
  assert.ok(sentTo(OTHER, /^Login saved for 127\.0\.0\.1 in your vault\. I could not delete your message with it: please delete it yourself\.$/));
  assert.deepEqual(Object.fromEntries(notte.vaults.get(theirs)!), { '127.0.0.1': { username: 'carol', password: PASSWORDS.carol } });
  assert.equal(notte.vaults.get(mine)!.get('127.0.0.1')?.username, 'bob', 'the first vault is untouched');

  // Neither password reached the event log, the history, the spans, the model, or any message the bot sent.
  await stop();
  const traces = everything(dataDir);
  for (const password of Object.values(PASSWORDS)) {
    assert.ok(!traces.includes(password), 'not in any file Browsy wrote (events, history, spans)');
    assert.ok(!models.bodies.some((b) => b.includes(password)), 'not sent to the model');
    assert.ok(!telegram.sent.some((s) => s.includes(password)), 'not in a message the bot sent');
  }
  assert.match(readFileSync(join(dataDir, 'events.jsonl'), 'utf8'), /Login saved for 127\.0\.0\.1\./);
  assert.match(readFileSync(join(dataDir, 'users', String(CHAT), 'history.jsonl'), 'utf8'), /Login saved for 127\.0\.0\.1\./, 'the history was read, and holds only the note');
  assert.match(everything(join(dataDir, 'monitor')), /log_in/, 'the spans were read');
  assert.ok(models.bodies.some((b) => b.includes('The person replied: Login saved for 127.0.0.1.')));
});

test("log_in solves the form's own human check before it presses the button", async () => {
  const { loginTools } = await import('../src/tools/login.ts');
  const [tool] = loginTools({ vaults: { stored: async () => 'username' } as never });
  const order: string[] = [];
  let solved = false;
  const browser = {
    observe: async () => ({ url: order.includes('click e3') ? 'https://letterboxd.example/' : 'https://letterboxd.example/sign-in/', title: 'Sign in', elements: [] }),
    vaultFill: async (field: string) => (order.push(`fill ${field}`), { ok: true }),
    solveCaptcha: async () => (order.push('solve'), (solved = true), { solved: true, message: 'CAPTCHA solved', code: 'captcha_solved' }),
    act: async (a: { tool: string; ref?: string }) => {
      // The page's own human check: a Turnstile widget until it is solved.
      if (a.tool === 'human_check') return { ok: true, data: { kind: solved ? 'none' : 'cloudflare', solved: false, evidence: 'Cloudflare Turnstile widget' } };
      if (a.tool === 'wait') return { ok: true };
      order.push(`${a.tool} ${a.ref}`);
      return { ok: true, output: 'ok' };
    },
  };
  const result = await tool!.run({ user_field: 'e1', password_field: 'e2', submit: 'e3' }, { level: 'worker', browser, chatId: 5 } as never);
  assert.equal(result.kind, 'ok');
  assert.deepEqual(order, ['fill username', 'fill password', 'solve', 'click e3']);
  assert.match(result.kind === 'ok' ? result.output : '', /its human check solved/);
});
