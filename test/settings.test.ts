// Settings: model endpoints and keys from the panel. A key is write-only: no API returns it, only
// its last 4 characters and when it was set. A key change waits for the owner's yes in Telegram,
// then applies live: the next model call uses the new key. Keys are kept only in BROWSY_MODELS_FILE
// (mode 600), never in the event log, spans, payloads or what the service prints.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startService } from '../src/service.ts';
import { openEndpointBook } from '../src/settings/endpoints.ts';
import { fakeKey } from './modelFake.ts';
import { botToken, CHAT, fakeTelegram, serve, until, type Json } from './serviceFakes.ts';

/** Every file under `dir`, read as text. */
const everything = (dir: string): string =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => readFileSync(join(e.parentPath, e.name), 'utf8'))
    .join('\n');

test('a key change from the panel waits for yes in Telegram, then the next model call uses it; no key is ever returned or recorded', { timeout: 120_000 }, async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'browsy-settings-'));
  const modelsFile = join(mkdtempSync(join(tmpdir(), 'browsy-models-')), 'models.json');
  const oldKey = fakeKey();
  const newKey = `${fakeKey()}-second`;
  const telegram = await fakeTelegram();
  const keysSeen: string[] = [];
  const models = await serve((url, body, headers?: Record<string, string | string[] | undefined>) => {
    void headers;
    if (!url.endsWith('/chat/completions')) return undefined;
    const forced = (body as Json).tool_choice?.function?.name;
    const call = (name: string, args: Json): Json => ({ content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
    const message = forced === 'name_task' ? call('name_task', { title: 'Kettles' }) : forced === 'split_tasks' ? call('split_tasks', { tasks: ['x'] }) : { content: 'The shop has kettles.' };
    return { choices: [{ message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 1 } };
  });
  // The fake model server is told the Authorization header through a wrapping proxy of fetch.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith(models.base)) {
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      keysSeen.push(auth.replace(/^Bearer\s+/i, ''));
    }
    return realFetch(input, init);
  }) as typeof fetch;
  const printed: string[] = [];
  const service = await startService(
    {
      TELEGRAM_BOT_TOKEN: botToken(),
      BROWSY_TELEGRAM_BASE_URL: telegram.base,
      TELEGRAM_ALLOWED_CHAT_IDS: String(CHAT),
      OPENAI_API_KEY: oldKey,
      OPENAI_BASE_URL: models.base,
      BROWSY_LEAD_MODEL: 'openai:gpt-5.5',
      BROWSY_BROWSER: 'local',
      BROWSY_DATA_DIR: dataDir,
      BROWSY_PANEL_PORT: '0',
      BROWSY_MODELS_FILE: modelsFile,
    },
    (line) => void printed.push(line),
  );
  t.after(async () => {
    globalThis.fetch = realFetch;
    await service.stop();
    await Promise.all([telegram.close(), models.close()]);
    rmSync(dataDir, { recursive: true, force: true });
  });
  const panel = service.panelUrl;
  const origin = { origin: panel, 'content-type': 'application/json' };

  const before = (await (await realFetch(`${panel}/api/settings`)).json()) as Json;
  assert.deepEqual(before.endpoints.map((e: Json) => [e.name, e.kind, e.hasKey, e.keyEnds]), [['openai', 'openai', true, oldKey.slice(-4)]]);
  assert.ok(!JSON.stringify(before).includes(oldKey), 'GET never returns a key');

  assert.equal((await realFetch(`${panel}/api/settings/endpoints`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'openai', kind: 'openai', key: newKey }) })).status, 403, 'a write without the page origin is refused');
  const proposed = await realFetch(`${panel}/api/settings/endpoints`, { method: 'POST', headers: origin, body: JSON.stringify({ name: 'openai', kind: 'openai', key: newKey }) });
  assert.equal(proposed.status, 202);
  await until(() => telegram.sent.some((m) => m.includes('Reply yes to apply')), 'the confirmation in Telegram');
  const ask = telegram.sent.find((m) => m.includes('Reply yes'))!;
  assert.equal(ask, 'OpenAI key changed from the panel (openai). Reply yes to apply.');
  assert.equal(((await (await realFetch(`${panel}/api/settings`)).json()) as Json).pending.what, 'key changed');

  // Before the yes, requests still use the old key.
  telegram.say('What does the shop say about kettles?');
  await until(() => telegram.sent.some((m) => /what should I call you/i.test(m)), 'the name question');
  telegram.say('Sam');
  await until(() => keysSeen.length > 0, 'a model call');
  await service.idle();
  assert.ok(keysSeen.every((k) => k === oldKey), 'the old key until the yes');

  telegram.say('yes');
  await until(() => telegram.sent.some((m) => m.startsWith('Applied: openai')), 'the change applied');
  // Calls from now on; the first request's last calls may still have been landing until the yes.
  const seen = keysSeen.length;
  const after = (await (await realFetch(`${panel}/api/settings`)).json()) as Json;
  assert.deepEqual([after.endpoints[0].keyEnds, after.pending, typeof after.endpoints[0].keySetAt], [newKey.slice(-4), null, 'number']);
  assert.equal(statSync(modelsFile).mode & 0o777, 0o600, 'the key file is mode 600');

  telegram.say('What does the shop say about teapots?');
  await until(() => keysSeen.length > seen, 'the next model call');
  await service.idle();
  assert.ok(keysSeen.slice(seen).every((k) => k === newKey), `the new key, live, with no restart: ${keysSeen.map((k) => (k === newKey ? 'new' : k === oldKey ? 'old' : '?')).join(' ')} from ${seen}`);

  // Neither key is anywhere in the data folder (events, spans, payloads) or in what the service printed.
  await service.stop();
  const recorded = everything(dataDir) + printed.join('\n');
  for (const key of [oldKey, newKey]) assert.ok(!recorded.includes(key), 'a key reached the data folder or the log');
});

test('the endpoint book: refuses bad input, holds a change 10 minutes, and keeps the key out of its view', () => {
  let now = 1_000_000;
  const key = fakeKey();
  const book = openEndpointBook({ env: { OPENAI_API_KEY: key }, now: () => now });
  assert.match((book.propose({ name: 'Open AI', kind: 'openai', key }) as { error: string }).error, /lower-case/);
  assert.match((book.propose({ name: 'openai', kind: 'anthropic', key }) as { error: string }).error, /new kind needs a new name/);
  assert.match((book.propose({ name: 'openai', kind: 'openai', baseUrl: 'http://evil.test' }) as { error: string }).error, /https/);
  assert.match((book.propose({ name: 'openai', kind: 'openai' }) as { error: string }).error, /Nothing changed/);
  assert.equal(book.propose({ name: 'openai', kind: 'openai', baseUrl: 'https://proxy.test/v1' }).ok, true);
  now += 11 * 60_000;
  assert.equal(book.pending(), null, 'a change not confirmed in 10 minutes is dropped');
  assert.equal(book.confirm(), null);
  assert.ok(!JSON.stringify(book.list()).includes(key));
});
