// Learning a recipe, end to end through the service with BROWSY_WATCH=on: a fake Telegram, a scripted
// model and local headless Chrome on the test site. Task 1's worker struggles (three clicks on a
// ref that is gone) before it searches; the watch monitor flags the error streak; after the answer
// the fixer proposes a recipe; the tool smith makes it from the worker's steps, as data; it passes
// its three test runs and is published; task 2's worker on the same site is offered use_recipe
// listing it, and uses it.
//
//   node explore/learn/scripted.ts           runs it and prints what happened
//   node explore/learn/scripted.ts --serve   then keeps the service up to read on the Trace screen
import { mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Fix, Flag, Recipe } from '../../src/contracts.ts';
import { startService, type Service } from '../../src/service.ts';
import { openRecipeLibrary } from '../../src/recipes/library.ts';
import { USE_RECIPE } from '../../src/recipes/tool.ts';
import { fakeKey } from '../../test/modelFake.ts';
import { botToken, CHAT, fakeTelegram, serve, until, type Json } from '../../test/serviceFakes.ts';
import { startSite } from '../../test/site.ts';

export const RECIPE = 'search_test_shop';
const REQUESTS = ['What does the test shop say when you search for blue kettle?', 'What does the test shop say when you search for red teapot?'];
const termOf = (request: string): string => /search for (.+)\?$/.exec(request)?.[1] ?? '';
const workerTask = (site: string, term: string): string => `Search the shop at ${site}/ for ${term} and report the line it shows.`;

/** Plays every part from the conversation it is sent: the orchestrators, both workers, the checker and the fixer. */
function play(site: string, offered: Map<string, string[]>) {
  return (body: Json): Json => {
    const messages = body.messages as Json[];
    const system = String(messages[0]?.content ?? '');
    const first = String(messages.find((m) => m.role === 'user')?.content ?? '');
    const results = messages.filter((m) => m.role === 'tool').map((m) => String(m.content));
    const seen = [...results].reverse().join('\n');
    const tools = ((body.tools ?? []) as Json[]).map((tool) => String(tool.function.name));
    const call = (name: string, args: Json): Json => ({ content: null, tool_calls: [{ id: `call_${messages.length}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
    const say = (content: string): Json => ({ content });
    const forced = body.tool_choice?.function?.name;
    if (forced === 'name_task') return call('name_task', { title: `Search for ${REQUESTS.map(termOf).find((t) => JSON.stringify(messages).includes(t)) ?? 'a thing'}` });
    if (forced === 'split_tasks') return call('split_tasks', { tasks: [first] });
    if (system.startsWith('You check the answer')) return say('{"verdict":"pass","feedback":""}');
    if (system.startsWith("You are Browsy's fixer")) {
      return say(
        JSON.stringify({
          kind: 'recipe',
          what: 'The worker clicked an element that was no longer on the page three times before it used the search box.',
          change: 'search_test_shop(search): opens the shop, types the text into the Search box and submits it, then shows the results page.',
          coreGap: false,
          recipe: RECIPE,
          success: 'You searched for',
        }),
      );
    }
    const request = REQUESTS.find((r) => r === first);
    if (request) {
      if (results.length === 0) return call('team', { action: 'start', agent: 'worker', name: `search ${termOf(request)}`, task: workerTask(site, termOf(request)) });
      if (results.length === 1) return call('team', { action: 'wait' });
      return say(`The shop says: ${/You searched for: [^\n"\\]*/.exec(seen)?.[0] ?? 'nothing'}`);
    }
    const term = REQUESTS.map(termOf).find((t) => first === workerTask(site, t));
    if (term) {
      offered.set(term, tools);
      const answer = (): Json => say(/You searched for: [^\n"\\]*/.exec(seen)?.[0] ?? 'The search showed nothing.');
      if (tools.includes(USE_RECIPE)) return results.length === 0 ? call(USE_RECIPE, { name: RECIPE, inputs: { search: term } }) : answer();
      // No recipe for this yet: the worker fumbles with a ref that is gone, then finds the search box.
      if (results.length === 0) return call('navigate', { url: `${site}/` });
      if (results.length <= 3) return call('click', { ref: 'e999' });
      if (results.length === 4) return call('type', { ref: /^(e\d+) textbox "Search"/m.exec(seen)?.[1] ?? 'e0', text: term, submit: true });
      return answer();
    }
    return say(`No script for: ${first.slice(0, 80)}`);
  };
}

export type LearnRun = {
  dataDir: string;
  answers: string[];
  flags: Flag[];
  fixes: Fix[];
  recipes: Recipe[];
  /** The tools each worker was offered, by search term. */
  offered: Map<string, string[]>;
  service: Service;
  log: string[];
  close(): Promise<void>;
};

const readLines = <T>(file: string): T[] => {
  try {
    return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as T);
  } catch {
    return [];
  }
};

/** Runs both tasks into `dataDir` and leaves the service running; `close` stops everything. */
export async function learnRun(dataDir: string, opts: { panelPort?: number } = {}): Promise<LearnRun> {
  mkdirSync(dataDir, { recursive: true });
  const site = await startSite();
  const telegram = await fakeTelegram();
  const offered = new Map<string, string[]>();
  const respond = play(site.url, offered);
  const models = await serve((url, body) => {
    if (!url.endsWith('/chat/completions')) return undefined;
    const message = respond(body);
    return { choices: [{ message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 1200, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 800 } } };
  });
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
      BROWSY_PANEL_PORT: String(opts.panelPort ?? 0),
      BROWSY_WATCH: 'on',
      BROWSY_PANEL_HOSTS: process.env.BROWSY_PANEL_HOSTS,
    },
    (line) => void log.push(line),
  );
  const close = async (): Promise<void> => {
    await service.stop();
    await Promise.all([telegram.close(), models.close(), site.close()]);
  };
  const fixesFile = join(dataDir, 'watch', 'fixes.jsonl');
  const settled = (): boolean => readLines<Fix>(fixesFile).some((fix) => fix.status === 'accepted' || fix.status === 'rejected');
  try {
    telegram.say(REQUESTS[0]!);
    await until(() => telegram.sent.length === 1, 'the name question');
    telegram.say('Sam');
    await until(() => telegram.sent.length === 4, 'the first answer', 60_000);
    await until(settled, 'the fixer settling the flag', 120_000);
    telegram.say(REQUESTS[1]!);
    await until(() => telegram.sent.length === 6, 'the second answer', 60_000);
    await service.idle();
  } catch (err) {
    await close();
    throw new Error(`${err instanceof Error ? err.message : String(err)}\nService log:\n${log.join('\n')}`);
  }
  const latest = <T extends { id: string }>(rows: T[]): T[] => [...new Map(rows.map((row) => [row.id, row])).values()];
  return {
    dataDir,
    answers: [telegram.sent[3] ?? '', telegram.sent[5] ?? ''],
    flags: latest(readLines<Flag>(join(dataDir, 'watch', 'flags.jsonl'))),
    fixes: latest(readLines<Fix>(fixesFile)),
    recipes: openRecipeLibrary({ file: join(dataDir, 'watch', 'recipes.jsonl') }).versions(),
    offered,
    service,
    log,
    close,
  };
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const dataDir = resolve(fileURLToPath(new URL('./out/', import.meta.url)), new Date().toISOString().replace(/[:.]/g, '-'));
  const serving = process.argv.includes('--serve');
  const run = await learnRun(dataDir, serving ? { panelPort: 4318 } : {});
  console.log(run.log.join('\n'));
  console.log('\nAnswers:', run.answers);
  console.log('Flags:', run.flags.map((f) => `${f.kind} ${f.severity} on ${f.site} (${f.status})`));
  console.log('Fixes:', run.fixes.map((f) => `${f.kind} ${f.status}: ${f.change}`));
  console.log('Recipes:', run.recipes.map((r) => `${r.id} ${r.status} on=${r.on} uses=${r.score.uses} passed=${r.score.passed} from trace ${r.from.trace}: ${r.steps.length} steps`));
  console.log('Offered:', Object.fromEntries([...run.offered].map(([term, tools]) => [term, 'use_recipe: ' + tools.includes(USE_RECIPE)])));
  console.log(`Data: ${dataDir}`);
  if (serving) console.log(`Trace screen: ${run.service.panelUrl}/monitor (Ctrl-C to stop)`);
  else await run.close();
}
