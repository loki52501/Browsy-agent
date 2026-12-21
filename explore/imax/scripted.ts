// The IMAX multi-agent run with nothing paid for: a scripted model and local headless Chrome on the test
// site, through the same lib.ts the real runs use. Two leads find "shows", then one worker per show checks
// it, under the lead that found it. Proves the trace tree without Notte or a model.
//
//   node explore/imax/scripted.ts      prints the run's CATScan report
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildReport } from '../../scripts/monitor-report.ts';
import { localChrome } from '../../src/browser/local.ts';
import type { ModelReply, ModelRequest } from '../../src/contracts.ts';
import { createFileTelemetry } from '../../src/monitor/store/file.ts';
import { startSite } from '../../test/site.ts';

const SHOWS: Record<string, string[]> = { Dune: ['7:00p', '9:30p'], Hexed: ['8:15p'] };

/** Each agent's script, by its request. Token counts grow per turn the way a real conversation's do. */
function scriptedModel(siteUrl: string): (req: ModelRequest) => Promise<ModelReply> {
  const turns = new Map<string, number>();
  return async (req) => {
    const first = req.messages[0];
    const request = first && first.role === 'user' ? (/^Task: (.*)$/m.exec(first.text)?.[1] ?? '') : '';
    const n = (turns.get(request) ?? 0) + 1;
    turns.set(request, n);
    // What the agent has seen, newest first: a ref is taken from the latest page that shows it.
    const seen = req.messages.filter((m) => m.role !== 'assistant').map((m) => m.text).reverse().join('\n');
    const page = seen;
    const usage = { input: 2_500 + 1_800 * n, output: 90 + 10 * n, cached: n > 1 ? 2_500 + 1_800 * (n - 1) : 0 };
    const act = (name: string, args: Record<string, unknown>): ModelReply => ({ text: '', calls: [{ id: `${n}-${name}`, name, args }], usage, stop: 'tool' });
    const lead = /^Find the (\w+) showtimes/.exec(request);
    if (lead) {
      const film = lead[1] ?? '';
      if (n === 1) return act('navigate', { url: siteUrl });
      if (n === 2 && film === 'Dune') return act('click', { ref: /^(e\d+) link "About us"/m.exec(page)?.[1] ?? 'e1' });
      return act('done', { answer: JSON.stringify({ shows: SHOWS[film] ?? [] }) });
    }
    const worker = /^Check the back row for (\w+) at (\S+)/.exec(request);
    const time = worker?.[2] ?? '';
    // One worker tries a code action over the five-line cap first, and is refused.
    const script = time === '9:30p' ? ['navigate', 'run_js', 'type', 'done'] : ['navigate', 'type', 'done'];
    const step = script[n - 1] ?? 'done';
    if (step === 'navigate') return act('navigate', { url: siteUrl });
    if (step === 'run_js') return act('run_js', { code: 'const rows = [];\nfor (const r of document.rows) {\n  rows.push(r);\n}\nrows.sort();\nreturn rows;' });
    if (step === 'type') return act('type', { ref: /^(e\d+) textbox "Search"/m.exec(page)?.[1] ?? 'e1', text: `back row ${time}`, submit: true });
    return act('done', { answer: JSON.stringify({ back_row: 'K', free: 4, seen: /You searched for: (.*)/.exec(page)?.[1] ?? '' }) });
  };
}

/** Runs the scripted run into `out` (its logs and <out>/monitor) and returns the trace id and its report. Once per process. */
export async function scriptedRun(out: string): Promise<{ traceId: string; report: string }> {
  Object.assign(process.env, { IMAX_OUT: out, IMAX_ENDPOINT: 'anthropic', IMAX_MODEL: 'claude-opus-5-5', MONITOR: 'on' });
  const lib = await import('./lib.ts');
  const site = await startSite();
  try {
    const complete = scriptedModel(site.url);
    lib.useParts({ complete: (_choice, req) => complete(req), browser: () => localChrome({ headless: true, tempDir: out }) });
    await lib.run('IMAX scripted run', async () => {
      const leads = await Promise.all(Object.keys(SHOWS).map((film) => lib.agent(`${film} lead`, `Find the ${film} showtimes on ${site.url}`, 6)));
      const jobs = leads.flatMap((lead) => {
        const shows: string[] = lead.outcome.kind === 'done' ? (lib.jsonIn(lead.outcome.answer)?.shows ?? []) : [];
        return shows.map((time) => ({ lead: lead.name, film: lead.name.split(' ')[0] ?? '', time }));
      });
      await Promise.all(jobs.map((job) => lib.agent(`${job.film} ${job.time}`, `Check the back row for ${job.film} at ${job.time} on ${site.url}`, 6, job.lead)));
    });
  } finally {
    await site.close();
  }
  const store = createFileTelemetry(join(out, 'monitor'));
  try {
    return { traceId: lib.runId, report: await buildReport(store, 'last') };
  } finally {
    await store.close();
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const out = mkdtempSync(join(tmpdir(), 'browsy-imax-scripted-'));
  const { report } = await scriptedRun(out);
  console.log(`\n${report}\n\nSpans are in ${join(out, 'monitor')}.`);
}
