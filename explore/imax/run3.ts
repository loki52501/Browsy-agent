// Three films at once on real Notte browsers: one request to a Browsy crew. The orchestrator decides
// how many subordinates and workers it needs; every worker has its own browser. No personal details,
// no purchase. Nothing here limits tokens, steps, workers or time: a session that keeps repeating
// itself is stopped by its own supervisor.
//
//   node explore/imax/run3.ts      then: node web/scripts/panel.ts explore/imax/out
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { env, model, OUT, RULES, runCrew, runId, stamp } from './lib.ts';

const DATE = 'Monday 21 December 2026';
const CITY_PAGE = 'https://www.fandango.com/san-francisco_ca_movietimes?date=2026-12-21';
const METREON = 'https://www.fandango.com/amc-metreon-16-aanem/theater-page?date=2026-12-21';

const REQUEST = [
  `Three films are showing in San Francisco on ${DATE}: "Dune: Part Three", "Avengers: Doomsday" and "Hexed". On Fandango, find the showtimes of each and tell me how the back row looks for each showing.`,
  'Which showtimes:',
  '- Dune: Part Three: only showtimes in an IMAX format.',
  '- Avengers: Doomsday: only showtimes on a premium big screen: IMAX, Dolby Cinema, PRIME, XD, ScreenX, 4DX or any format the page marks as large format. If San Francisco has none for this film, say so and use the standard showtimes at the biggest multiplex instead.',
  '- Hexed: showtimes on any screen and in any format.',
  'For each showing, go forward only as far as the seat map (if asked how many tickets, choose 1 adult). The back row is the row furthest from the screen. Report its row label, how many seats it has and which of them are free. Count only real seats, not wheelchair or companion spaces. If a showing has no reserved seating, say so.',
  `Where to look: the city list of theatres is ${CITY_PAGE} ; AMC Metreon 16 is ${METREON} ; each theatre has its own page with every film, format and showtime.`,
  'Work on the three films at the same time, and on the showings of a film at the same time.',
  'Answer with one section per film. In it, one line per showing: theatre, format, time, back row label, seats in the back row, free seats. Then say what could not be checked and why.',
].join('\n');

const run = await runCrew('Three films', REQUEST, { notes: RULES, checked: true });

const films = run.agents.filter((agent) => agent.role === 'subordinate');
const summary = {
  trace: runId,
  model: `${model.endpoint}:${model.model}`,
  outcome: run.result,
  wallSeconds: run.wallSeconds,
  agents: run.agents.length,
  byRole: Object.fromEntries(['orchestrator', 'subordinate', 'worker'].map((role) => [role, run.agents.filter((agent) => agent.role === role).length])),
  browsers: run.browsers.length,
  // Tokens and cost as CATScan recorded them.
  tokens: run.summary?.tokens ?? null,
  costUsd: run.summary?.costUsd ?? null,
  llmCalls: run.summary?.llmCalls ?? null,
  toolCalls: run.summary?.toolCalls ?? null,
  toolErrors: run.summary?.toolErrors ?? null,
  anomalies: run.summary?.anomalies ?? null,
  films: films.map((film) => ({ ...film, workers: run.agents.filter((agent) => agent.path.startsWith(`${film.path}/`)).length })),
  rows: run.agents,
};
const file = join(OUT, `${stamp}-summary3.json`);
writeFileSync(file, JSON.stringify(summary, null, 1));
console.log(`\n=== ${run.result.kind} after ${run.wallSeconds}s: ${run.agents.length} agents, ${run.browsers.length} browsers, cost ${summary.costUsd === null ? 'unknown' : `$${summary.costUsd.toFixed(2)}`} ===`);
console.log(run.result.kind === 'done' ? run.result.answer : JSON.stringify(run.result));
console.log(`\nSummary: ${file}\nTrace screen: node web/scripts/panel.ts ${OUT}`);

// ---- replay videos: ready about half a minute after a browser stops ----
await new Promise((resolve) => setTimeout(resolve, 35_000));
let saved = 0;
for (const [index, sessionId] of run.browsers.entries()) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await fetch(`https://api.notte.cc/sessions/${sessionId}/replay`, { headers: { authorization: `Bearer ${env.NOTTE_API_KEY}` } });
    const replay = res.ok ? ((await res.json()) as { mp4_url?: string }) : {};
    if (replay.mp4_url) {
      writeFileSync(join(OUT, `${stamp}-browser-${String(index + 1).padStart(2, '0')}.mp4`), Buffer.from(await (await fetch(replay.mp4_url)).arrayBuffer()));
      saved += 1;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 8000));
  }
}
console.log(`videos saved: ${saved} of ${run.browsers.length}`);
