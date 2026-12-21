// Three films at once: one lead per film finds the showtimes, then a pool of workers checks back rows,
// every agent in its own Notte browser. No personal details, no purchase.
import { writeFileSync } from 'node:fs';
import { agent, at, env, jsonIn, model, RULES, run, stamp, started } from './lib.ts';
import type { Result } from './lib.ts';

const DATE = 'Monday 21 December 2026';
const CITY_PAGE = 'https://www.fandango.com/san-francisco_ca_movietimes?date=2026-12-21';
const METREON = 'https://www.fandango.com/amc-metreon-16-aanem/theater-page?date=2026-12-21';
const PER_FILM = Number(env.IMAX_PER_FILM ?? 4);
const POOL = Number(env.IMAX_POOL ?? 6);

const films = [
  { key: 'Dune', title: 'Dune: Part Three', want: `only showtimes in an IMAX format`, start: METREON },
  { key: 'Doomsday', title: 'Avengers: Doomsday', want: `only showtimes on a premium big screen: IMAX, Dolby Cinema, PRIME, XD, ScreenX, 4DX or any format the page marks as large format. If San Francisco has none for this film, say so in the note and return the standard showtimes at the biggest multiplex instead`, start: METREON },
  { key: 'Hexed', title: 'Hexed', want: `showtimes on any screen and in any format`, start: CITY_PAGE },
];

type Show = { theatre: string; page: string; format: string; time: string };

// One CATScan trace for the whole run: the run is the orchestrator, the leads its subordinates, the workers theirs.
const all = await run('IMAX run 3: three films', async () => {
// ---- leads, one per film, all at once ----
const leads = await Promise.all(
  films.map((film) =>
    agent(
      `${film.key} lead`,
      `Find showtimes of "${film.title}" in San Francisco for ${DATE} on Fandango: ${film.want}. Start at ${film.start} . The city list of theatres is at ${CITY_PAGE} and each theatre has its own page with every film and format. Page text is cut off after a few thousand characters, so read listings with run_js in one go: collect, for the film's block, each format heading and the showtime links under it. Return at most ${PER_FILM} showtimes, later in the day preferred, spread across formats and theatres where there is a choice. ${RULES} Call done with ONLY this JSON: {"shows":[{"theatre":"...","page":"<that theatre's page address>","format":"<exact format name as shown>","time":"<as shown, e.g. 7:45p>"}],"note":"<one line>"}`,
      16,
    ),
  ),
);
const jobs: { film: (typeof films)[number]; show: Show }[] = [];
leads.forEach((lead, index) => {
  const film = films[index]!;
  const shows: Show[] = lead.outcome.kind === 'done' ? (jsonIn(lead.outcome.answer)?.shows ?? []) : [];
  console.log(`${at()} ${film.key}: ${shows.length} showtime(s): ${shows.map((s) => `${s.time} ${s.format} @ ${s.theatre}`).join('; ') || JSON.stringify(lead.outcome).slice(0, 300)}`);
  for (const show of shows.slice(0, PER_FILM)) jobs.push({ film, show });
});

// ---- workers, POOL at a time ----
const results: (Result & { film: string; show: Show })[] = [];
let next = 0;
let running = 0;
let peak = 0;
const worker = async (): Promise<void> => {
  while (next < jobs.length) {
    const job = jobs[next++]!;
    peak = Math.max(peak, ++running);
    const { film, show } = job;
    const result = await agent(
      `${film.key} ${show.time}`,
      `Check back-row seat availability for one showing: "${film.title}", ${show.format}, ${show.time}, ${DATE}, at ${show.theatre}. Go to ${show.page} . In the "${film.title}" listing, under the ${show.format} format, click the ${show.time} showtime. Go forward only as far as the seat map (if asked how many tickets, choose 1 adult). ${RULES} On the seat map, the back row is the row furthest from the screen. Work out its row label, how many seats it has, and which of them are free. Count only real seats, not wheelchair spaces or companion spaces. If the element list does not show the seats, use run_js to read the seat map from the page (seat buttons, their labels and whether they are available or taken). If this showing has no reserved seating, say so. Call done with ONLY this JSON: {"reached_seat_map":true|false,"back_row":"<row label>","seats_in_back_row":<number>,"free_in_back_row":<number>,"free_seats":["<labels>"],"rows_seen":"<first to last row label>","note":"<one line: what stopped you or anything uncertain>"}`,
      22,
      `${film.key} lead`,
    ).catch((error): Result => ({ name: `${film.key} ${show.time}`, outcome: { kind: 'failed', error: String(error) }, steps: 0, input: 0, cached: 0, seconds: 0, sessionId: '' }));
    running -= 1;
    results.push({ ...result, film: film.key, show });
  }
};
const workersStarted = Date.now();
await Promise.all(Array.from({ length: Math.min(POOL, jobs.length) }, worker));

// ---- report ----
const all = [...leads, ...results];
const summary = {
  model: `${model.endpoint}:${model.model}`,
  wallSeconds: Math.round((Date.now() - started) / 1000),
  workerPhaseSeconds: Math.round((Date.now() - workersStarted) / 1000),
  agents: all.length,
  peakBrowsersAtOnce: Math.max(peak, leads.length),
  tokens: { input: all.reduce((n, a) => n + a.input, 0), cached: all.reduce((n, a) => n + a.cached, 0) },
  agentSecondsIfRunOneByOne: all.reduce((n, a) => n + a.seconds, 0),
  leadNotes: leads.map((lead, i) => ({ film: films[i]!.key, kind: lead.outcome.kind, steps: lead.steps, seconds: lead.seconds, note: lead.outcome.kind === 'done' ? jsonIn(lead.outcome.answer)?.note : lead.outcome })),
  rows: results.map((r) => ({ film: r.film, theatre: r.show.theatre, format: r.show.format, time: r.show.time, kind: r.outcome.kind, steps: r.steps, seconds: r.seconds, answer: r.outcome.kind === 'done' ? (jsonIn(r.outcome.answer) ?? r.outcome.answer.slice(0, 400)) : r.outcome })),
};
writeFileSync(`explore/imax/out/${stamp}-summary3.json`, JSON.stringify(summary, null, 1));
console.log('\n=== SUMMARY WRITTEN ===');
return all;
});

// ---- replay videos ----
await new Promise((resolve) => setTimeout(resolve, 35_000));
let saved = 0;
for (const a of all) {
  if (!a.sessionId) continue;
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await fetch(`https://api.notte.cc/sessions/${a.sessionId}/replay`, { headers: { authorization: `Bearer ${env.NOTTE_API_KEY}` } });
    const replay = res.ok ? ((await res.json()) as { mp4_url?: string }) : {};
    if (replay.mp4_url) {
      writeFileSync(`explore/imax/out/${stamp}-${a.name.replace(/[^a-z0-9]+/gi, '_')}.mp4`, Buffer.from(await (await fetch(replay.mp4_url)).arrayBuffer()));
      saved += 1;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 8000));
  }
}
console.log(`videos saved: ${saved} of ${all.length}`);
