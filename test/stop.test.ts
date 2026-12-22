// Stopping the service as systemd does (SIGTERM) while a task runs with its browser open: the task
// is stopped, the browser closed, the recorder flushed, the live marker gone, and the process exits 0.
// And the live marker itself: kept while a request is in flight, only by the live service.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { findChrome } from '../src/browser/local.ts';
import { liveInFlight, markInFlight, waitForLiveIdle } from '../src/live.ts';
import { fakeKey } from './modelFake.ts';
import { botToken, CHAT, fakeTelegram, serve, until, type Json } from './serviceFakes.ts';
import { startSite } from './site.ts';

const skip = findChrome() ? false : 'Chrome not found: install Google Chrome or set BROWSY_CHROME';
const REQUEST = 'What does the test shop say about kettles?';

/** Every process under `pid`, children first found by their parent. */
const descendants = (pid: number): number[] => {
  const table = execFileSync('ps', ['-eo', 'pid=,ppid='], { encoding: 'utf8' })
    .trim()
    .split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number) as [number, number]);
  const out: number[] = [];
  const walk = (parent: number): void => {
    for (const [child, of] of table) if (of === parent) (out.push(child), walk(child));
  };
  walk(pid);
  return out;
};
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('SIGTERM mid-task: the task is stopped, its browser closed, the recorder flushed, the marker gone, exit 0', { skip, timeout: 120_000 }, async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'browsy-stop-'));
  const liveDir = mkdtempSync(join(tmpdir(), 'browsy-live-'));
  const site = await startSite();
  const telegram = await fakeTelegram();
  let workerWaiting = false;
  const models = await serve(async (url, body) => {
    if (!url.endsWith('/chat/completions')) return undefined;
    const messages = body.messages as Json[];
    const first = String(messages.find((m) => m.role === 'user')?.content ?? '');
    const results = messages.filter((m) => m.role === 'tool').length;
    const forced = body.tool_choice?.function?.name;
    const call = (name: string, args: Json): Json => ({ content: null, tool_calls: [{ id: `c${messages.length}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
    let message: Json;
    if (forced === 'name_task') message = call('name_task', { title: 'Kettle question' });
    else if (forced === 'split_tasks') message = call('split_tasks', { tasks: [first] });
    else if (first === REQUEST) message = results === 0 ? call('team', { action: 'start', agent: 'worker', name: 'shop', task: `Look at ${site.url}/` }) : call('team', { action: 'wait' });
    else if (results === 0) message = call('navigate', { url: `${site.url}/` });
    else {
      // The worker has its browser open and is thinking when the stop comes: this call never answers.
      workerWaiting = true;
      await new Promise(() => undefined);
      message = { content: 'never' };
    }
    return { choices: [{ message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 1 } };
  });
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TELEGRAM_BOT_TOKEN: botToken(),
    BROWSY_TELEGRAM_BASE_URL: telegram.base,
    TELEGRAM_ALLOWED_CHAT_IDS: String(CHAT),
    OPENAI_API_KEY: fakeKey(),
    OPENAI_BASE_URL: models.base,
    BROWSY_LEAD_MODEL: 'openai:gpt-5.5',
    BROWSY_BROWSER: 'local',
    BROWSY_DATA_DIR: dataDir,
    BROWSY_PANEL_PORT: '0',
    BROWSY_LIVE: '1',
    BROWSY_LIVE_DIR: liveDir,
    ...(process.env.BROWSY_CHROME ? { BROWSY_CHROME: process.env.BROWSY_CHROME } : {}),
  };
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/main.ts', import.meta.url))], { cwd: mkdtempSync(join(tmpdir(), 'browsy-cwd-')), env: env as NodeJS.ProcessEnv, stdio: 'ignore' });
  const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
  t.after(async () => {
    child.kill('SIGKILL');
    await Promise.all([telegram.close(), models.close(), site.close()]);
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(liveDir, { recursive: true, force: true });
  });

  telegram.say(REQUEST);
  await until(() => telegram.sent.length === 1, 'the name question', 60_000);
  telegram.say('Sam');
  await until(() => workerWaiting, 'the worker to be mid-task with its browser open', 60_000);
  assert.equal(liveInFlight({ BROWSY_LIVE_DIR: liveDir }), 1, 'the live marker holds the request in flight');
  const browsers = descendants(child.pid!);
  assert.ok(browsers.length > 0, 'Chrome runs under the service');

  child.kill('SIGTERM');
  assert.equal(await exited, 0, 'a clean exit');
  await until(() => browsers.every((pid) => !alive(pid)), 'every browser process to be gone', 10_000);
  const events = readFileSync(join(dataDir, 'events.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { type: string });
  assert.equal(events.filter((e) => e.type.startsWith('task.')).at(-1)?.type, 'task.stopped', 'the running task was stopped');
  const spans = readFileSync(join(dataDir, 'monitor', 'telemetry.jsonl'), 'utf8');
  assert.match(spans, /"kind":"task"[^\n]*"status":"cancelled"/, "the stopped task's span reached the disk");
  assert.equal(existsSync(join(liveDir, 'inflight')), false, 'the live marker is gone');
});

test('the live marker: counted while set, ignored when its process is gone, and a waiter goes on once it clears', async (t) => {
  const liveDir = mkdtempSync(join(tmpdir(), 'browsy-live-'));
  t.after(() => rmSync(liveDir, { recursive: true, force: true }));
  const env = { BROWSY_LIVE_DIR: liveDir };
  assert.equal(liveInFlight(env), 0);
  markInFlight(2, env);
  assert.equal(liveInFlight(env), 2);
  let waited = false;
  const waiting = waitForLiveIdle({ env, pollMs: 20, log: () => void (waited = true) }).then(() => 'idle');
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(waited, true, 'the waiter said it waits');
  markInFlight(0, env);
  assert.equal(await waiting, 'idle');
  const { writeFileSync } = await import('node:fs');
  writeFileSync(join(liveDir, 'inflight'), JSON.stringify({ pid: 2 ** 22 + 12345, tasks: 3 }));
  assert.equal(liveInFlight(env), 0, 'a marker of a dead process does not count');
});
