// Multi-screen test: one lead agent finds the IMAX showtimes, then one worker agent per showtime checks the
// back row, each in its own Notte browser, all at once. No personal details, no purchase.
process.loadEnvFile('.env');
import { appendFileSync, writeFileSync } from 'node:fs';
import { runTask } from '../../src/agent/loop.ts';
import { notteBrowser } from '../../src/browser/notte.ts';
import type { EventBody, Inbox, Task, TaskId, TaskOutcome } from '../../src/contracts.ts';
import { createRouter, endpointsFromEnv } from '../../src/models/router.ts';

const env = process.env;
const router = createRouter(endpointsFromEnv(env));
const model = { endpoint: 'openai', model: env.IMAX_MODEL ?? 'gpt-5.5' };
const TOKEN_CAP = Number(env.IMAX_TOKEN_CAP ?? 220_000);
const MAX_WORKERS = Number(env.IMAX_WORKERS ?? 5);
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const started = Date.now();
const at = () => `${((Date.now() - started) / 1000).toFixed(0)}s`.padStart(4);
const RULES = 'Never log in, never type any personal detail, never buy anything. If a page demands a login, phone number, email or payment, stop and call done saying so. If a pop-up covers the page, close it first (its close button may be an unnamed icon button). Never use ask_user.';
const inbox: Inbox = { drain: () => [], next: async () => 'Nobody is available. Do not get past this. Call done and say where you stopped.' };

type Result = { name: string; outcome: TaskOutcome; steps: number; input: number; cached: number; seconds: number; sessionId: string };

async function agent(name: string, request: string, maxSteps: number): Promise<Result> {
  const log = `explore/imax/out/${stamp}-${name.replace(/[^a-z0-9]+/gi, '_')}.jsonl`;
  writeFileSync(log, '');
  const task: Task = { id: name as TaskId, title: name, request, channel: { kind: 'telegram', chatId: 0 }, status: 'running', model, steps: 0, createdAt: Date.now(), updatedAt: Date.now() };
  const abort = new AbortController();
  const use = { steps: 0, input: 0, cached: 0 };
  let sessionId = '';
  const begun = Date.now();
  const emit = (body: EventBody): void => {
    appendFileSync(log, JSON.stringify(body.type === 'browser.opened' ? { ...body, liveViewUrl: '<masked>' } : body) + '\n');
    if (body.type === 'step.model') {
      use.input += body.usage.input;
      use.cached += body.usage.cached ?? 0;
      if (use.input > TOKEN_CAP) abort.abort(new Error('token cap'));
    } else if (body.type === 'step.action') {
      use.steps += 1;
      const r = body.result;
      console.log(`${at()} [${name}] ${body.record.i}. ${(body.record.label ?? body.action.tool).slice(0, 60)} -> ${r.ok ? body.record.effect : 'FAIL ' + r.errorClass} | ${body.record.urlAfter.replace('https://www.fandango.com', '').slice(0, 60)}`);
    } else if (body.type === 'anomaly') {
      console.log(`${at()} [${name}] ! ${body.anomaly.type} -> ${body.remedy.kind}`);
    } else if (body.type === 'browser.opened') {
      console.log(`${at()} [${name}] browser opened`);
    }
  };
  const limit = setTimeout(() => abort.abort(new Error('time limit')), 6 * 60_000);
  const outcome = await runTask({ task, complete: (req) => router.complete(model, req), browser: notteBrowser({ apiKey: env.NOTTE_API_KEY!, onSession: (id) => (sessionId = id) }), emit, inbox, signal: abort.signal, maxSteps, contextTokens: 200_000 });
  clearTimeout(limit);
  console.log(`${at()} [${name}] ${outcome.kind} after ${use.steps} steps`);
  return { name, outcome, ...use, seconds: Math.round((Date.now() - begun) / 1000), sessionId };
}

const jsonIn = (text: string): any => {
  const from = text.indexOf('{');
  const to = text.lastIndexOf('}');
  try {
    return from >= 0 ? JSON.parse(text.slice(from, to + 1)) : undefined;
  } catch {
    return undefined;
  }
};

// ---- lead ----
const lead = await agent(
  'Lead',
  `Find every IMAX showtime of "Dune: Part Three" in San Francisco for Monday 21 December 2026 on Fandango. Start at https://www.fandango.com/amc-metreon-16-aanem/theater-page?date=2026-12-21 (AMC Metreon 16, the city's IMAX). Read the Dune: Part Three listing there and pick out only the showtimes in an IMAX format (there may be several formats, such as IMAX 70mm, IMAX with Laser, Dolby, standard). Then glance at https://www.fandango.com/san-francisco_ca_movietimes?date=2026-12-21 only to see whether any other San Francisco theatre lists an IMAX format for this film. ${RULES} Call done with ONLY this JSON and nothing else: {"shows":[{"theatre":"...","page":"<theatre page address>","format":"<exact format name as shown>","time":"<as shown, e.g. 7:45 PM>"}],"note":"<one line: anything odd, or empty>"}`,
  14,
);
const shows: { theatre: string; page: string; format: string; time: string }[] = lead.outcome.kind === 'done' ? (jsonIn(lead.outcome.answer)?.shows ?? []) : [];
console.log(`\n${at()} lead found ${shows.length} IMAX showtime(s):`, shows.map((s) => `${s.time} ${s.format}`).join(', ') || JSON.stringify(lead.outcome).slice(0, 400));

// ---- workers, all at once ----
const picked = shows.slice(0, MAX_WORKERS);
const workers = await Promise.all(
  picked.map((show) =>
    agent(
      `${show.time}`,
      `Check back-row seat availability for one showing: "Dune: Part Three", ${show.format}, ${show.time}, Monday 21 December 2026, at ${show.theatre}. Go to ${show.page} . In the Dune: Part Three listing, under the ${show.format} format, click the ${show.time} showtime. Go forward only as far as the seat map (if asked how many tickets, choose 1 adult). ${RULES} On the seat map, the back row is the row furthest from the screen. Work out its row label, how many seats it has, and which of them are free. If the element list does not show the seats, use run_js to read the seat map from the page (seat buttons, their labels and whether they are available or taken). Call done with ONLY this JSON: {"time":"${show.time}","format":"${show.format}","reached_seat_map":true|false,"back_row":"<row label>","seats_in_back_row":<number>,"free_in_back_row":<number>,"free_seats":["<labels>"],"rows_seen":"<first to last row label>","note":"<one line: what stopped you or anything uncertain>"}`,
      22,
    ).catch((error): Result => ({ name: show.time, outcome: { kind: 'failed', error: String(error) }, steps: 0, input: 0, cached: 0, seconds: 0, sessionId: '' })),
  ),
);

// ---- report ----
const all = [lead, ...workers];
const summary = {
  model: `${model.endpoint}:${model.model}`,
  wallSeconds: Math.round((Date.now() - started) / 1000),
  shows,
  skippedShows: shows.length - picked.length,
  agents: all.map((a) => ({ name: a.name, kind: a.outcome.kind, steps: a.steps, seconds: a.seconds, input: a.input, cached: a.cached, answer: a.outcome.kind === 'done' ? (jsonIn(a.outcome.answer) ?? a.outcome.answer.slice(0, 600)) : a.outcome })),
};
writeFileSync(`explore/imax/out/${stamp}-summary.json`, JSON.stringify(summary, null, 1));
console.log('\n=== SUMMARY ===\n' + JSON.stringify(summary, null, 1));

// ---- replay videos ----
await new Promise((resolve) => setTimeout(resolve, 35_000));
for (const a of all) {
  if (!a.sessionId) continue;
  for (let attempt = 0; attempt < 6; attempt++) {
    const res = await fetch(`https://api.notte.cc/sessions/${a.sessionId}/replay`, { headers: { authorization: `Bearer ${env.NOTTE_API_KEY}` } });
    const replay = res.ok ? ((await res.json()) as { mp4_url?: string }) : {};
    if (replay.mp4_url) {
      const file = `explore/imax/out/${stamp}-${a.name.replace(/[^a-z0-9]+/gi, '_')}.mp4`;
      writeFileSync(file, Buffer.from(await (await fetch(replay.mp4_url)).arrayBuffer()));
      console.log('video saved:', file);
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 10_000));
  }
}
