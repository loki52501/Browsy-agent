// The IMAX multi-agent run with nothing paid for: a scripted model and local headless Chrome on the test
// site, through the same lib.ts and the same crew the real runs use. The orchestrator starts a lead per
// film; each lead puts one worker on finding the film's "shows", then one worker on each show. Proves the
// three-level trace without Notte or a model.
//
//   node explore/imax/scripted.ts      prints the run's CATScan report
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildReport } from '../../scripts/monitor-report.ts';
import { localChrome } from '../../src/browser/local.ts';
import type { ModelEndpoint, ModelReply, ModelRequest, ToolCall } from '../../src/contracts.ts';
import { createFileTelemetry } from '../../src/monitor/store/file.ts';
import { startSite } from '../../test/site.ts';

const SHOWS: Record<string, string[]> = { Dune: ['7:00p', '9:30p'], Hexed: ['8:15p'] };
const REQUEST = 'Check the back rows for Dune and Hexed tonight.';

/** Each agent's part, chosen by the task it was started on. Token counts grow per turn the way a real conversation's do. */
function scriptedEndpoint(siteUrl: string): ModelEndpoint {
  const play = (req: ModelRequest): ModelReply => {
    const first = req.messages[0];
    const task = first && first.role === 'user' ? first.text : '';
    const n = req.messages.filter((m) => m.role === 'assistant').length + 1;
    // What the agent has read, newest first: a ref is taken from the latest page that shows it.
    const seen = req.messages.filter((m) => m.role === 'tool').map((m) => m.text).reverse().join('\n');
    const usage = { input: 2_500 + 1_800 * n, output: 90 + 10 * n, cached: n > 1 ? 2_500 + 1_800 * (n - 1) : 0 };
    const act = (...calls: [string, Record<string, unknown>][]): ModelReply => ({ text: '', calls: calls.map(([name, args], i): ToolCall => ({ id: `${n}-${i}-${name}`, name, args })), usage, stop: 'tool' });
    const say = (text: string): ModelReply => ({ text, calls: [], usage, stop: 'end' });
    const start = (agent: string, name: string, work: string): [string, Record<string, unknown>] => ['team', { action: 'start', agent, name, task: work }];
    const wait = (): ModelReply => act(['team', { action: 'wait' }]);

    if (task === REQUEST) {
      if (n === 1) return act(...Object.keys(SHOWS).map((film) => start('subordinate', `${film} lead`, `Find the ${film} showtimes on ${siteUrl} and check the back row of each`)));
      return n === 2 ? wait() : say(`Back rows checked.\n${seen.split('\n').filter((line) => line.includes('[done]')).join('\n')}`);
    }
    const lead = /^Find the (\w+) showtimes on \S+ and check/.exec(task);
    if (lead) {
      const film = lead[1] ?? '';
      if (n === 1) return act(start('worker', `${film} shows`, `List the ${film} showtimes on ${siteUrl}`));
      if (n === 2 || n === 4) return wait();
      const shows: string[] = JSON.parse(/\{"shows":.*?\}/.exec(seen)?.[0] ?? '{"shows":[]}').shows;
      if (n === 3) return act(...shows.map((time) => start('worker', `${film} ${time}`, `Check the back row for ${film} at ${time} on ${siteUrl}`)));
      return say(`${film}: ${shows.length} show(s), back row K, 4 seats free in each.`);
    }
    const finder = /^List the (\w+) showtimes/.exec(task);
    if (finder) {
      const film = finder[1] ?? '';
      if (n === 1) return act(['navigate', { url: siteUrl }]);
      if (n === 2 && film === 'Dune') return act(['click', { ref: /^(e\d+) link "About us"/m.exec(seen)?.[1] ?? 'e1' }]);
      return say(JSON.stringify({ shows: SHOWS[film] ?? [] }));
    }
    const time = /^Check the back row for \w+ at (\S+)/.exec(task)?.[1] ?? '';
    // One worker tries a code action over the five-line cap first, and is refused.
    const script = time === '9:30p' ? ['navigate', 'run_js', 'type'] : ['navigate', 'type'];
    const step = script[n - 1];
    if (step === 'navigate') return act(['navigate', { url: siteUrl }]);
    if (step === 'run_js') return act(['run_js', { code: 'const rows = [];\nfor (const r of document.rows) {\n  rows.push(r);\n}\nrows.sort();\nreturn rows;' }]);
    if (step === 'type') return act(['type', { ref: /^(e\d+) textbox "Search"/m.exec(seen)?.[1] ?? 'e1', text: `back row ${time}`, submit: true }]);
    return say(JSON.stringify({ back_row: 'K', free: 4, seen: /You searched for: (.*)/.exec(seen)?.[1] ?? '' }));
  };
  return { name: 'anthropic', kind: 'anthropic', contextTokens: 200_000, complete: async (_model, req) => play(req) };
}

/** Runs the scripted run into `out` (<out>/monitor) and returns the trace id, the answer and the report. Once per process. */
export async function scriptedRun(out: string): Promise<{ traceId: string; answer: string; report: string }> {
  Object.assign(process.env, { IMAX_OUT: out, IMAX_ENDPOINT: 'anthropic', IMAX_MODEL: 'claude-opus-5-5', MONITOR: 'on' });
  const lib = await import('./lib.ts');
  const site = await startSite();
  let answer = '';
  try {
    const endpoint = scriptedEndpoint(site.url);
    lib.useParts({ endpoint: () => endpoint, browser: () => localChrome({ headless: true, tempDir: out }) });
    const { result } = await lib.runCrew('IMAX scripted run', REQUEST);
    answer = result.kind === 'done' ? result.answer : JSON.stringify(result);
  } finally {
    await site.close();
  }
  const store = createFileTelemetry(join(out, 'monitor'));
  try {
    return { traceId: lib.runId, answer, report: await buildReport(store, 'last') };
  } finally {
    await store.close();
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const out = mkdtempSync(join(tmpdir(), 'browsy-imax-scripted-'));
  const { answer, report } = await scriptedRun(out);
  console.log(`\n${answer}\n\n${report}\n\nSpans are in ${join(out, 'monitor')}.\nSee the run on the Trace screen: node web/scripts/panel.ts ${out}`);
}
