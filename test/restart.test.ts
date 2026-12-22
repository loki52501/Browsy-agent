// A crash mid-task: the service is killed while a task runs; started again on the same data folder,
// it marks the task stopped, never runs it again by itself, and tells the person once, naming it.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { startService } from '../src/service.ts';
import { fakeKey } from './modelFake.ts';
import { botToken, CHAT, fakeTelegram, serve, until, type Json } from './serviceFakes.ts';

const REQUEST = 'What does the test shop say about kettles?';

test('a task running when the service is killed is stopped on the next start, not run again, and the person is told once', { timeout: 120_000 }, async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'browsy-restart-'));
  const telegram = await fakeTelegram();
  let orchestratorCalls = 0;
  const models = await serve(async (url, body) => {
    if (!url.endsWith('/chat/completions')) return undefined;
    const messages = body.messages as Json[];
    const first = String(messages.find((m) => m.role === 'user')?.content ?? '');
    const forced = body.tool_choice?.function?.name;
    const call = (name: string, args: Json): Json => ({ content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
    let message: Json;
    if (forced === 'name_task') message = call('name_task', { title: 'Kettle question' });
    else if (forced === 'split_tasks') message = call('split_tasks', { tasks: [first] });
    else if (first === REQUEST) {
      // The task is mid-run when the service dies: this call never answers.
      orchestratorCalls++;
      await new Promise(() => undefined);
      message = { content: 'never' };
    } else message = { content: 'ok' };
    return { choices: [{ message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 1 } };
  });
  const env = {
    TELEGRAM_BOT_TOKEN: botToken(),
    BROWSY_TELEGRAM_BASE_URL: telegram.base,
    TELEGRAM_ALLOWED_CHAT_IDS: String(CHAT),
    OPENAI_API_KEY: fakeKey(),
    OPENAI_BASE_URL: models.base,
    BROWSY_LEAD_MODEL: 'openai:gpt-5.5',
    BROWSY_BROWSER: 'local',
    BROWSY_DATA_DIR: dataDir,
    BROWSY_PANEL_PORT: '0',
  };
  // The first service is its own process, run from an empty folder so it reads no .env, and killed outright.
  const childEnv: Record<string, string | undefined> = { PATH: process.env.PATH, HOME: process.env.HOME, ...env };
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/main.ts', import.meta.url))], { cwd: mkdtempSync(join(tmpdir(), 'browsy-cwd-')), env: childEnv as NodeJS.ProcessEnv, stdio: 'ignore' });
  const exited = new Promise((resolve) => child.on('exit', resolve));
  let service: Awaited<ReturnType<typeof startService>> | undefined;
  t.after(async () => {
    child.kill('SIGKILL');
    await service?.stop();
    await Promise.all([telegram.close(), models.close()]);
    rmSync(dataDir, { recursive: true, force: true });
  });

  telegram.say(REQUEST);
  await until(() => telegram.sent.length === 1, 'the name question', 60_000);
  telegram.say('Sam');
  await until(() => orchestratorCalls === 1, 'the task to be running', 60_000);
  child.kill('SIGKILL');
  await exited;
  const before = telegram.sent.length;

  service = await startService(env, () => undefined);
  await until(() => telegram.sent.length > before, 'the message about the stopped task', 30_000);
  await new Promise((resolve) => setTimeout(resolve, 500));
  const after = telegram.sent.slice(before);
  assert.deepEqual(after, ['Kettle question\nStopped: Browsy restarted while "Kettle question" was running. It will not run again by itself; send the request again to run it.']);
  const [task] = [...service.store.state().tasks.values()];
  assert.equal(task?.status, 'stopped');
  await service.idle();
  assert.equal(orchestratorCalls, 1, 'the task was not run again');
});
