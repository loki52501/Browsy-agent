// The whole service on a Telegram request: a fake Bot API, a fake model provider, real headless Chrome
// on the local test site. The request runs as an orchestrator that starts a worker, and the answer,
// the trace, the person's history and the watch monitor's baseline all follow from that one message.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { findChrome } from '../src/browser/local.ts';
import { NAME_QUESTION } from '../src/channels/nameQuestion.ts';
import type { TraceDetailResponse, TracesResponse } from '../src/monitor/api.ts';
import { startService } from '../src/service.ts';
import { fakeKey } from './modelFake.ts';
import { startSite } from './site.ts';

const skip = findChrome() ? false : 'Chrome not found: install Google Chrome or set BROWSY_CHROME to run the service end to end';
const CHAT = 5;
/** Assembled at run time, so no file holds a literal shaped like a real bot token. */
const botToken = (): string => [String(CHAT * 1000), ['not', 'a', 'real', 'token'].join('-')].join(':');

type Json = Record<string, any>;
async function serve(handle: (url: string, body: Json) => Promise<Json | undefined> | Json | undefined): Promise<{ base: string; close(): Promise<void> }> {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const reply = await handle(req.url ?? '', JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Json);
    res.writeHead(reply ? 200 : 404, { 'content-type': 'application/json' }).end(JSON.stringify(reply ?? { ok: false, error_code: 404, description: 'Not Found' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** api.telegram.org for one chat: long polling in, and every message the bot sends kept in order. */
async function fakeTelegram() {
  const sent: string[] = [];
  const updates: Json[] = [];
  let wake: (() => void) | undefined;
  const api = await serve(async (url, body) => {
    const method = /^\/bot[^/]+\/(\w+)$/.exec(url)?.[1];
    if (method === 'sendMessage') return { ok: true, result: { message_id: 900 + sent.push(String(body.text)) } };
    if (method === 'createForumTopic') return { ok: false, error_code: 400, description: 'Bad Request: the chat is not a forum' };
    if (method !== 'getUpdates') return undefined;
    const ready = () => updates.filter((u) => u.update_id >= (body.offset ?? 0));
    if (ready().length === 0 && Number(body.timeout) > 0) await new Promise<void>((resolve) => (wake = resolve));
    return { ok: true, result: ready() };
  });
  return {
    ...api,
    sent,
    say(text: string) {
      updates.push({ update_id: updates.length + 1, message: { message_id: updates.length + 1, chat: { id: CHAT }, text } });
      wake?.();
    },
    close: async () => {
      wake?.();
      await api.close();
    },
  };
}

const REQUEST = 'What does the shop say when you search for blue kettle?';
const WORKER_TASK = 'Search the shop for blue kettle and report the line it shows.';

/** A Chat Completions provider that plays each agent's part from the conversation it is sent. */
async function fakeModels(siteUrl: string) {
  const asked: { system: string; first: string; tools: string[] }[] = [];
  const call = (name: string, args: Json): Json => ({ content: null, tool_calls: [{ id: `call_${asked.length}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
  const say = (content: string): Json => ({ content });
  const play = (body: Json): Json => {
    const messages = body.messages as Json[];
    const system = String(messages[0]?.content ?? '');
    const first = String(messages.find((m) => m.role === 'user')?.content ?? '');
    const turn = messages.filter((m) => m.role === 'assistant').length;
    const last = String(messages.findLast((m) => m.role === 'tool')?.content ?? '');
    asked.push({ system, first, tools: ((body.tools ?? []) as Json[]).map((tool) => tool.function.name) });
    const forced = body.tool_choice?.function?.name;
    if (forced === 'name_task') return call('name_task', { title: 'Blue kettle search' });
    if (forced === 'split_tasks') return call('split_tasks', { tasks: [REQUEST] });
    if (system.startsWith('You check the answer')) return say('{"verdict":"pass","feedback":""}');
    if (first === REQUEST) {
      if (turn === 0) return call('team', { action: 'start', agent: 'worker', name: 'kettle search', task: WORKER_TASK });
      if (turn === 1) return call('team', { action: 'wait' });
      return say(`The shop says: ${/You searched for: [^.\n]*/.exec(last)?.[0] ?? 'nothing'}`);
    }
    if (first === WORKER_TASK) {
      if (turn === 0) return call('navigate', { url: siteUrl });
      if (turn === 1) return call('type', { ref: /^(e\d+) textbox "Search"/m.exec(last)?.[1] ?? 'e0', text: 'blue kettle', submit: true });
      return say(/You searched for: .*/.exec(last)?.[0] ?? 'The search showed nothing.');
    }
    return say(`No script for: ${first}`);
  };
  const api = await serve((url, body) => {
    if (!url.endsWith('/chat/completions')) return undefined;
    const message = play(body);
    return { choices: [{ message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 1200, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 800 } } };
  });
  return { ...api, asked };
}

async function until(check: () => boolean, what: string, ms = 30_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test('a Telegram request runs as an orchestrator and a worker in a real browser, and the answer, the trace, the history and the baseline follow', { skip }, async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'browsy-service-'));
  const site = await startSite();
  const telegram = await fakeTelegram();
  const models = await fakeModels(site.url);
  const lines: string[] = [];
  const service = await startService(
    {
      TELEGRAM_BOT_TOKEN: botToken(),
      BROWSY_TELEGRAM_BASE_URL: telegram.base,
      TELEGRAM_ALLOWED_CHAT_IDS: String(CHAT),
      OPENAI_API_KEY: fakeKey(),
      OPENAI_BASE_URL: models.base,
      BROWSY_LEAD_MODEL: 'openai:gpt-5.5',
      BROWSY_BROWSER: 'local',
      BROWSY_DATA_DIR: dataDir,
      BROWSY_PANEL_PORT: '0',
    },
    (line) => void lines.push(line),
  );
  t.after(async () => {
    await service.stop();
    await Promise.all([telegram.close(), models.close(), site.close()]);
    rmSync(dataDir, { recursive: true, force: true });
  });
  assert.ok(lines.some((line) => line.endsWith(`Read it at ${service.panelUrl}/monitor or with: node scripts/monitor-report.ts last`)), lines.join('\n'));

  // A new person is asked their name first; the request they sent runs once they answer.
  telegram.say(REQUEST);
  await until(() => telegram.sent.length === 1, 'the name question');
  assert.equal(telegram.sent[0], NAME_QUESTION);
  assert.equal(service.store.state().tasks.size, 0);
  telegram.say("I'm Loki");
  await until(() => telegram.sent.length === 4, 'the answer');
  assert.deepEqual(telegram.sent.slice(1), [
    'Nice to meet you, Loki.',
    'Blue kettle search\nNew task. Reply to this message to add to it, or send /stop to stop it.',
    'Blue kettle search\nThe shop says: You searched for: blue kettle',
  ]);
  const [task] = [...service.store.state().tasks.values()];
  assert.ok(task);
  assert.deepEqual([task.status, task.steps], ['done', 4]);

  // Each level was offered its own tools, and the checker read the orchestrator's answer.
  const offered = (first: string) => models.asked.find((a) => a.first === first && !a.system.startsWith('You check'))?.tools ?? [];
  assert.ok(offered(REQUEST).includes('team') && !offered(REQUEST).includes('navigate'));
  assert.ok(offered(WORKER_TASK).includes('navigate') && !offered(WORKER_TASK).includes('team'));
  assert.equal(models.asked.filter((a) => a.system.startsWith('You check the answer')).length, 1);

  // The trace is the request: two agents, their model calls with tokens and cost, the worker's steps on the site.
  const api = async <T>(path: string): Promise<T> => (await fetch(`${service.panelUrl}/monitor/api${path}`)).json() as Promise<T>;
  await until(() => existsSync(join(dataDir, 'watch', 'baselines.jsonl')), 'the watch monitor judging the task after its answer went out');
  const traces = await api<TracesResponse>('/traces');
  assert.deepEqual(traces.items.map((s) => [s.traceId, s.goal, s.status, s.agents]), [[task.id, REQUEST, 'done', 2]]);
  const { spans, summary } = await api<TraceDetailResponse>(`/traces/${task.id}`);
  const agents = spans.filter((s) => s.kind === 'task').map((s) => [s.agent, s.attrs.role, s.attrs.job, s.attrs.outcome]);
  assert.deepEqual(agents, [
    ['/blue-kettle-search', 'orchestrator', 'orchestrator', 'done'],
    ['/blue-kettle-search/kettle-search', 'worker', 'worker', 'done'],
  ]);
  const llm = spans.filter((s) => s.kind === 'llm' && s.agent.startsWith('/blue-kettle-search'));
  assert.equal(llm.length, 7, 'three calls each and the checker');
  assert.ok(llm.every((s) => s.model === 'gpt-5.5' && s.tokens?.cacheRead === 800 && (s.costUsd ?? 0) > 0));
  assert.ok(summary.costUsd > 0);
  const steps = spans.filter((s) => s.kind === 'tool' && s.agent === '/blue-kettle-search/kettle-search');
  assert.deepEqual(steps.map((s) => [s.name, s.attrs.ok, s.attrs.effect, s.site]), [
    ['navigate', true, 'navigated', '127.0.0.1'],
    ['type', true, 'navigated', '127.0.0.1'],
  ]);
  assert.ok(steps.every((s) => typeof s.attrs.session === 'string' && s.attrs.job === 'worker' && typeof s.attrs.label === 'string'));

  // What was said and done is in the person's history, and the watch monitor learned what this job takes.
  const history = readFileSync(join(dataDir, 'users', String(CHAT), 'history.jsonl'), 'utf8');
  assert.match(history, /You searched for: blue kettle/);
  assert.match(history, /navigate \{\\"url\\"/);
  const baseline = JSON.parse(readFileSync(join(dataDir, 'watch', 'baselines.jsonl'), 'utf8').trim().split('\n')[0] ?? '{}') as Json;
  assert.deepEqual([baseline.site, baseline.job, baseline.steps, baseline.runs], ['127.0.0.1', 'worker', 2, 1]);
});
