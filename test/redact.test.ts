// Nothing the service prints, which under systemd is the journal, holds a key, the bot token or a
// Notte link, even when a model's error echoes the key and Telegram's refusal names the token.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createRedactor } from '../src/redact.ts';
import { fakeKey } from './modelFake.ts';
import { botToken, CHAT, serve, type Json } from './serviceFakes.ts';

// Built when the test runs, so no literal shaped like a key is in the repo.
const NOTTE_LINK = ['https://', 'viewer.', 'notte', '.cc/sessions/', 'abc123def456'].join('');

test('the scrubber removes secret values from the environment, bot-token URLs, Notte links and key shapes', () => {
  const key = fakeKey();
  const scrub = createRedactor({ OPENAI_API_KEY: key, TELEGRAM_BOT_TOKEN: botToken(), BROWSY_DATA_DIR: '/data/live' });
  const line = `401 Incorrect API key provided: ${key}. GET https://api.telegram.org/bot${botToken()}/getUpdates failed. Watch: ${NOTTE_LINK}. Data in /data/live.`;
  const out = scrub(line);
  assert.ok(!out.includes(key) && !out.includes(botToken()) && !out.includes('notte.cc'), out);
  assert.match(out, /Data in \/data\/live\./, 'what is not secret stays');
});

test('the service as run under systemd prints no key, token or Notte link, even in errors that carry them', { timeout: 60_000 }, async (t) => {
  const key = fakeKey();
  const token = botToken();
  const smolKey = ['smk', 'test', 'x'.repeat(24)].join('_');
  let refused = 0;
  const sent: string[] = [];
  const telegram = await serve((url, body: Json) => {
    if (url.endsWith('/getUpdates')) {
      // The first polls fail with a description that names the token; then one message arrives.
      if (refused++ < 2) return { ok: false, error_code: 401, description: `Unauthorized: bot${token} at ${NOTTE_LINK}` };
      if (refused === 3) return { ok: true, result: [{ update_id: 1, message: { message_id: 1, chat: { id: CHAT }, text: 'Find kettles' } }] };
      // The answer to the name question, so the request goes to the model.
      if (refused === 4) return { ok: true, result: [{ update_id: 2, message: { message_id: 2, chat: { id: CHAT }, text: 'Sam' } }] };
      return new Promise((resolve) => setTimeout(() => resolve({ ok: true, result: [] }), Math.min(Number(body.timeout ?? 0), 1) * 1000));
    }
    if (url.endsWith('/sendMessage')) {
      sent.push(String(body.text));
      // A refusal that names the token and the key, which the service prints as a send error.
      return sent.length > 2 ? { ok: false, error_code: 400, description: `Bad Request at bot${token}: ${key}` } : { ok: true, result: { message_id: sent.length } };
    }
    return { ok: true, result: true };
  });
  // A model endpoint that refuses with a 401 whose message echoes the key, as OpenAI's does.
  const modelServer = createServer((_req, res) => void res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: `Incorrect API key provided: ${key}. Session ${NOTTE_LINK}`, type: 'invalid_request_error' } })));
  await new Promise<void>((resolve) => modelServer.listen(0, '127.0.0.1', resolve));
  const models = { base: `http://127.0.0.1:${(modelServer.address() as AddressInfo).port}`, close: () => new Promise<void>((resolve) => (modelServer.closeAllConnections(), modelServer.close(() => resolve()))) };
  const dataDir = mkdtempSync(join(tmpdir(), 'browsy-journal-'));
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TELEGRAM_BOT_TOKEN: token,
    BROWSY_TELEGRAM_BASE_URL: telegram.base,
    TELEGRAM_ALLOWED_CHAT_IDS: String(CHAT),
    OPENAI_API_KEY: key,
    OPENAI_BASE_URL: models.base,
    BROWSY_LEAD_MODEL: 'openai:gpt-5.5',
    BROWSY_BROWSER: 'local',
    BROWSY_DATA_DIR: dataDir,
    BROWSY_PANEL_PORT: '0',
    SMOLMACHINES_API_KEY: smolKey,
  };
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/main.ts', import.meta.url))], { cwd: mkdtempSync(join(tmpdir(), 'browsy-cwd-')), env: env as NodeJS.ProcessEnv });
  let printed = '';
  child.stdout.on('data', (chunk) => (printed += String(chunk)));
  child.stderr.on('data', (chunk) => (printed += String(chunk)));
  const exited = new Promise((resolve) => child.on('exit', resolve));
  t.after(async () => {
    child.kill('SIGKILL');
    await Promise.all([telegram.close(), models.close()]);
    rmSync(dataDir, { recursive: true, force: true });
  });
  const deadline = Date.now() + 30_000;
  while (!(/poll failed/.test(printed) && /Could not send/.test(printed)) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
  child.kill('SIGTERM');
  await exited;
  assert.match(printed, /Telegram poll failed/, 'the refusal was printed');
  assert.match(printed, /Could not send/, 'the send error was printed');
  for (const secret of [key, token, smolKey, 'notte.cc']) assert.ok(!printed.includes(secret), `printed output holds ${secret === 'notte.cc' ? 'a Notte link' : 'a secret'}:\n${printed}`);
  // What goes to the person is scrubbed too: the model's error echoed the key and a Notte link.
  assert.ok(sent.length > 2, sent.join('\n'));
  for (const text of sent) assert.ok(!text.includes(key) && !text.includes('notte.cc'), text);
});
