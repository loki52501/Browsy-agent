// CATScan end to end on the real thing, as a test service: a fake Telegram test chat (not a real
// person's), the real model, Notte browsers and the smol computer, a throwaway data folder, and the
// panel on BROWSY_PANEL_PORT (default 4319). It waits for "go" in the file named by GO_FILE, sends
// the request, and keeps running until stopped, so the panel can be watched before, during and after.
//
//   GO_FILE=/tmp/go node explore/catscan/demo.ts "request text"
process.loadEnvFile('.env');
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { waitForLiveIdle } from '../../src/live.ts';
import { startService } from '../../src/service.ts';
import { botToken, CHAT, fakeTelegram, until } from '../../test/serviceFakes.ts';

await waitForLiveIdle();
const request = process.argv[2] ?? 'What are the titles and points of the top 5 stories on https://news.ycombinator.com right now?';
const telegram = await fakeTelegram();
const dataDir = mkdtempSync(join(tmpdir(), 'browsy-catscan-demo-'));
const service = await startService(
  {
    TELEGRAM_BOT_TOKEN: botToken(),
    BROWSY_TELEGRAM_BASE_URL: telegram.base,
    TELEGRAM_ALLOWED_CHAT_IDS: String(CHAT),
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    BROWSY_LEAD_MODEL: 'openai:gpt-5.5',
    BROWSY_JUDGE_MODEL: 'openai:gpt-5.4-mini',
    NOTTE_API_KEY: process.env.NOTTE_API_KEY,
    BROWSY_BROWSER: 'notte',
    SMOLMACHINES_API_KEY: process.env.SMOLMACHINES_API_KEY,
    BROWSY_COMPUTER_IMAGE: process.env.BROWSY_COMPUTER_IMAGE,
    BROWSY_DATA_DIR: dataDir,
    BROWSY_PANEL_PORT: process.env.BROWSY_PANEL_PORT ?? '4319',
    BROWSY_PANEL_HOSTS: 'browser-cloud.taila4a750.ts.net',
    BROWSY_HOST_LABEL: 'AWS t3.medium ip-172-26-11-127 (test service)',
  },
  (line) => console.log(line),
);
console.log(`data folder ${dataDir}`);
const go = process.env.GO_FILE ?? '/tmp/claude-1000/s/426962601080/scratchpad/go';
while (!existsSync(go)) await new Promise((resolve) => setTimeout(resolve, 500));
// DEMO_REPEAT runs the request that many times, a minute apart, so someone opening the panel later still catches one running.
const repeat = Math.max(1, Number(process.env.DEMO_REPEAT ?? 1));
const busy = () => [...service.store.state().tasks.values()].some((t) => !['done', 'failed', 'stopped'].includes(t.status));
for (let n = 1; n <= repeat; n++) {
  const tasks = service.store.state().tasks.size;
  telegram.say(request);
  if (n === 1) {
    await until(() => telegram.sent.length >= 1, 'the name question', 60_000);
    telegram.say('Sam');
  }
  await until(() => service.store.state().tasks.size > tasks, 'the task', 120_000).catch(() => undefined);
  await until(() => !busy(), 'the answer', 900_000).catch(() => undefined);
  console.log(`run ${n} of ${repeat} done at ${new Date().toISOString()}: ${String(telegram.sent.at(-1)).slice(0, 120).replace(/\n/g, ' ')}`);
  if (n < repeat) await new Promise((resolve) => setTimeout(resolve, 60_000));
}
console.log('sent:', telegram.sent.length);
await new Promise(() => undefined);
