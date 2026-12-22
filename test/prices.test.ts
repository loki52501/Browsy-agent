// Model prices: an unpriced model's calls cost null (CATScan shows "not priced", never $0), and a price
// set on the Settings screen applies live: the model's own usage and CATScan's span cost use it from the
// next call. Prices are kept in prices.json beside the models file, with no Telegram confirmation.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ChatModel } from '../src/models/chatModel.ts';
import type { Price } from '../src/models/items.ts';
import { startService } from '../src/service.ts';
import { callCost, totalCost } from '../web/src/lib/format.ts';
import { parseTraceDetail, parseTraces } from '../web/src/api/parse.ts';
import { botToken, CHAT, fakeTelegram, serve, until, type Json } from './serviceFakes.ts';
import { fakeKey } from './modelFake.ts';

async function untilAsync(check: () => Promise<boolean>, what: string, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}.`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

test('a price set in Settings costs the next call; before it, the model is not priced', { timeout: 120_000 }, async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'browsy-prices-'));
  const modelsDir = mkdtempSync(join(tmpdir(), 'browsy-models-'));
  const telegram = await fakeTelegram();
  const models = await serve((url, body) => {
    if (!url.endsWith('/chat/completions')) return undefined;
    const forced = (body as Json).tool_choice?.function?.name;
    const call = (name: string, args: Json): Json => ({ content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
    const message = forced === 'name_task' ? call('name_task', { title: 'Kettles' }) : forced === 'split_tasks' ? call('split_tasks', { tasks: ['x'] }) : { content: 'The shop has kettles.' };
    return { choices: [{ message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 1000, completion_tokens: 100 } };
  });
  const service = await startService(
    {
      TELEGRAM_BOT_TOKEN: botToken(),
      BROWSY_TELEGRAM_BASE_URL: telegram.base,
      TELEGRAM_ALLOWED_CHAT_IDS: String(CHAT),
      OPENAI_API_KEY: fakeKey(),
      OPENAI_BASE_URL: models.base,
      BROWSY_LEAD_MODEL: 'openai:house-model',
      BROWSY_JUDGE_MODEL: 'openai:house-model',
      BROWSY_BROWSER: 'local',
      BROWSY_DATA_DIR: dataDir,
      BROWSY_PANEL_PORT: '0',
      BROWSY_MODELS_FILE: join(modelsDir, 'models.json'),
    },
    () => undefined,
  );
  t.after(async () => {
    await service.stop();
    await Promise.all([telegram.close(), models.close()]);
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(modelsDir, { recursive: true, force: true });
  });
  const panel = service.panelUrl;
  const origin = { origin: panel, 'content-type': 'application/json' };
  const settings = async () => (await (await fetch(`${panel}/api/settings`)).json()) as Json;
  const llmSpans = async () => {
    const list = parseTraces(await (await fetch(`${panel}/monitor/api/traces`)).json());
    const details = await Promise.all(list.items.map(async (s) => parseTraceDetail(await (await fetch(`${panel}/monitor/api/traces/${encodeURIComponent(s.traceId)}`)).json())));
    return { summaries: list.items, spans: details.flatMap((d) => d.spans).filter((s) => s.kind === 'llm') };
  };

  const before = await settings();
  const opus = before.prices.find((p: Json) => p.model === 'claude-opus-5-6');
  assert.deepEqual(opus, { model: 'claude-opus-5-6', builtIn: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }, owner: null }, 'GET settings returns the built-in prices');
  assert.equal(before.prices.some((p: Json) => p.model === 'house-model'), false);

  telegram.say('What does the shop say about kettles?');
  await until(() => telegram.sent.some((m) => /what should I call you/i.test(m)), 'the name question');
  telegram.say('Sam');
  await until(() => telegram.sent.some((m) => m.includes('kettles')), 'the answer');
  await service.idle();
  await untilAsync(async () => (await llmSpans()).summaries.length > 0, 'the trace summary');
  const unpriced = await llmSpans();
  assert.ok(unpriced.spans.length > 0 && unpriced.spans.every((s) => s.costUsd === null), 'an unpriced model costs null, not $0');
  const summary = unpriced.summaries[0]!;
  assert.equal(summary.unpricedCalls, summary.llmCalls);
  assert.equal(totalCost(summary.costUsd, summary.llmCalls, summary.unpricedCalls), 'not priced');
  assert.equal(callCost(unpriced.spans[0]!.costUsd), 'not priced');

  const price = { model: 'house-model', input: 2, output: 10, cacheRead: null, cacheWrite: null };
  assert.equal((await fetch(`${panel}/api/settings/prices`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(price) })).status, 403, 'a write without the page origin is refused');
  assert.equal((await fetch(`${panel}/api/settings/prices`, { method: 'POST', headers: origin, body: JSON.stringify({ ...price, input: -1 }) })).status, 400);
  const saved = await fetch(`${panel}/api/settings/prices`, { method: 'POST', headers: origin, body: JSON.stringify(price) });
  assert.equal(saved.status, 200);
  assert.deepEqual((await settings()).prices.find((p: Json) => p.model === 'house-model'), { model: 'house-model', builtIn: null, owner: { input: 2, output: 10, cacheRead: null, cacheWrite: null } });
  assert.deepEqual(JSON.parse(readFileSync(join(modelsDir, 'prices.json'), 'utf8')), { 'house-model': { input: 2, output: 10, cacheRead: null, cacheWrite: null } }, 'kept beside the models file');

  const seen = unpriced.spans.length;
  telegram.say('What does the shop say about teapots?');
  await untilAsync(async () => (await llmSpans()).spans.length > seen, 'the next model call');
  await service.idle();
  const priced = (await llmSpans()).spans.filter((s) => s.costUsd !== null);
  assert.ok(priced.length > 0, 'calls after the change are priced');
  for (const s of priced) assert.equal(s.costUsd, (1000 * 2 + 100 * 10) / 1_000_000);

  // Back to the built-in price (here none): the file no longer has it.
  await fetch(`${panel}/api/settings/prices`, { method: 'POST', headers: origin, body: JSON.stringify({ model: 'house-model', reset: true }) });
  assert.equal((await settings()).prices.some((p: Json) => p.model === 'house-model'), false);
  assert.ok(existsSync(join(modelsDir, 'prices.json')));

  // Limits sit beside the prices: browsers at once runs from the next open, tasks at once from the next start.
  assert.deepEqual((await settings()).limits, { saved: { tasksAtOnce: 3, browsersAtOnce: 6, notteProxies: false }, running: { tasksAtOnce: 3, browsersAtOnce: 6, notteProxies: false } });
  assert.equal((await fetch(`${panel}/api/settings/limits`, { method: 'POST', headers: origin, body: JSON.stringify({ tasksAtOnce: 0 }) })).status, 400);
  const limited = await fetch(`${panel}/api/settings/limits`, { method: 'POST', headers: origin, body: JSON.stringify({ tasksAtOnce: 5, browsersAtOnce: 2 }) });
  assert.deepEqual(await limited.json(), { limits: { saved: { tasksAtOnce: 5, browsersAtOnce: 2, notteProxies: false }, running: { tasksAtOnce: 3, browsersAtOnce: 2, notteProxies: false } } });
  assert.deepEqual(JSON.parse(readFileSync(join(modelsDir, 'limits.json'), 'utf8')), { tasksAtOnce: 5, browsersAtOnce: 2 });
  // Notte's proxies: switched on from Settings, applying to the next browser.
  const proxied = await fetch(`${panel}/api/settings/limits`, { method: 'POST', headers: origin, body: JSON.stringify({ notteProxies: true }) });
  assert.equal(((await proxied.json()) as { limits: { saved: { notteProxies: boolean } } }).limits.saved.notteProxies, true);
  const bad = await fetch(`${panel}/api/settings/limits`, { method: 'POST', headers: origin, body: JSON.stringify({ notteProxies: 'yes' }) });
  assert.equal(bad.status, 400);
});

test("a model's usage reads its price at each call, so a changed price costs the next call", async () => {
  let price: Price = { input: 1, output: 1 };
  const model = new ChatModel({
    model: 'house-model',
    price: () => price,
    endpoint: {
      name: 'fake',
      contextTokens: 100_000,
      complete: async () => ({ text: 'ok', calls: [], usage: { input: 1_000_000, output: 1_000_000 }, stop: 'end' }),
    } as never,
  });
  const ask = () => model.complete({ instructions: '', items: [], tools: [] } as never);
  assert.equal((await ask()).usage.costUsd, 2);
  price = { input: 3, output: 5, cached: 0.3, written: 4 };
  assert.equal((await ask()).usage.costUsd, 8);
});

test('CATScan cost text: one call not priced is "not priced", a total with some is "partly priced"', () => {
  assert.equal(callCost(null), 'not priced');
  assert.equal(callCost(0), '$0');
  assert.equal(totalCost(0, 3, 3), 'not priced');
  assert.equal(totalCost(0.5, 3, 1), '$0.50, partly priced');
  assert.equal(totalCost(0.5, 3, 0), '$0.50');
});
