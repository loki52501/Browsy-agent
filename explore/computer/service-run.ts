// The service's own path to the agent's computer, against real smol: one Telegram-shaped request
// from a test chat (a fake Telegram, chat 5, not a real person), a scripted model, local Chrome on the
// test shop. The worker saves the page and runs a script on the computer the service makes for that
// user; at the end of the request the machine is paused. Then this script checks smol and deletes it.
//
//   node explore/computer/service-run.ts
process.loadEnvFile('.env');
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ownerKey } from '../../src/computer/computers.ts';
import { smolClient } from '../../src/jobs/smol.ts';
import { startService } from '../../src/service.ts';
import { fakeKey } from '../../test/modelFake.ts';
import { botToken, CHAT, fakeTelegram, serve, until, type Json } from '../../test/serviceFakes.ts';
import { startSite } from '../../test/site.ts';

const REQUEST = 'How many products does the test shop list on its front page?';
const site = await startSite();
const telegram = await fakeTelegram();
const scripts: string[] = [];
const models = await serve((url, body) => {
  if (!url.endsWith('/chat/completions')) return undefined;
  const messages = body.messages as Json[];
  const system = String(messages[0]?.content ?? '');
  const first = String(messages.find((m) => m.role === 'user')?.content ?? '');
  const results = messages.filter((m) => m.role === 'tool').map((m) => String(m.content));
  const call = (name: string, args: Json): Json => ({ content: null, tool_calls: [{ id: `call_${messages.length}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
  const say = (content: string): Json => ({ content });
  const forced = body.tool_choice?.function?.name;
  let message: Json;
  if (forced === 'name_task') message = call('name_task', { title: 'Count products' });
  else if (forced === 'split_tasks') message = call('split_tasks', { tasks: [first] });
  else if (system.startsWith('You check the answer')) message = say('{"verdict":"pass","feedback":""}');
  else if (first === REQUEST) message = results.length === 0 ? call('team', { action: 'start', agent: 'worker', name: 'count', task: `Count the products on ${site.url}/` }) : results.length === 1 ? call('team', { action: 'wait' }) : say(`The shop: ${/\{"read"[^}]*\}/.exec(results.join('\n'))?.[0] ?? results.at(-1)?.slice(-200)}`);
  else if (first.startsWith('Count the products')) {
    const script = 'import json, re\nhtml = open("pages/shop.html").read()\nprint(json.dumps({"read": len(re.findall(r"<a ", html)), "dropped": {}, "bytes": len(html)}))';
    if (results.length === 0) message = call('navigate', { url: `${site.url}/` });
    else if (results.length === 1) message = call('save_page', { name: 'shop' });
    else if (results.length === 2) message = (scripts.push(script), call('run_script', { language: 'python', script }));
    else message = say(results.at(-1)!.split('\n').slice(-1)[0]!);
  } else message = say(`No script for: ${first.slice(0, 60)}`);
  return { choices: [{ message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10 } };
});
const dataDir = mkdtempSync(join(tmpdir(), 'browsy-service-computer-'));
const log: string[] = [];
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
    SMOLMACHINES_API_KEY: process.env.SMOLMACHINES_API_KEY,
    BROWSY_COMPUTER_IMAGE: process.env.BROWSY_COMPUTER_IMAGE,
  },
  (line) => void log.push(line),
);
const smol = smolClient({ apiKey: process.env.SMOLMACHINES_API_KEY ?? '' });
const key = ownerKey({ kind: 'user', user: `tg-${CHAT}` });
const t0 = Date.now();
try {
  telegram.say(REQUEST);
  await until(() => telegram.sent.length === 1, 'the name question');
  telegram.say('Sam');
  await until(() => telegram.sent.length >= 4, 'the answer', 180_000);
  await service.idle();
  console.log(`answer after ${((Date.now() - t0) / 1000).toFixed(1)} s: ${telegram.sent.at(-1)}`);
  const [machine] = await smol.list(`browsy-owner=${key}`);
  console.log('the user\'s machine after the request:', machine ? `${machine.id.slice(0, 12)} ${machine.state}, labels ${JSON.stringify(machine.labels)}` : 'NONE');
  const lockLeft = (await import('node:fs')).existsSync(join(dataDir, 'lease', 'machine.lock'));
  console.log('lease held after the request:', lockLeft);
} catch (error) {
  console.log('FAILED:', error instanceof Error ? error.message.slice(0, 600) : error);
  console.log(log.slice(-15).join('\n'));
} finally {
  await service.stop();
  await Promise.all([telegram.close(), models.close(), site.close()]);
  for (const machine of await smol.list(`browsy-owner=${key}`)) {
    await smol.remove(machine.id);
    for (let n = 0; n < 15; n++) {
      const all = (await (await fetch('https://api.smolmachines.com/v1/checkpoints', { headers: { authorization: `Bearer ${process.env.SMOLMACHINES_API_KEY}` } })).json()) as { checkpoints?: { id: string; machineId?: string }[] };
      const mine = (all.checkpoints ?? []).filter((c) => c.machineId === machine.id);
      if (mine.length === 0 && n > 2) break;
      for (const cp of mine) await smol.deleteCheckpoint(cp.id);
      await new Promise((r) => setTimeout(r, 2000));
    }
    console.log('test machine and its checkpoints deleted');
  }
}
