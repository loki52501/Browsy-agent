// The numbers for one Cleartrip crew run, from its trace: the worker's steps with their effect and the
// page they ended on, time on the results page, tool errors, and every step that said nothing
// changed when the read right after it found the page changed (a page that changed late).
//   node explore/flight/report.ts <traceId> [data dir, default explore/imax/out]
import { readFileSync } from 'node:fs';
const [traceId, dir = 'explore/imax/out'] = process.argv.slice(2);
const lines = (file: string) => readFileSync(`${dir}/monitor/${file}`, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const spans = lines('telemetry.jsonl').flatMap((r: any) => (r.s && r.s.traceId === traceId ? [r.s] : []));
const payloads = new Map(lines('payloads.jsonl').flatMap((r: any) => (r.p?.traceId === traceId || r.traceId === traceId ? [[r.p?.spanId ?? r.spanId, r.p ?? r]] : [])));
const READS = new Set(['find', 'read_page', 'read_text', 'screenshot', 'zoom', 'wait', 'tabs', 'snapshot']);
const tools = spans.filter((s: any) => s.kind === 'tool' && s.agent?.split('/').length > 2).sort((a: any, b: any) => a.startedAt - b.startedAt);
const urlOf = (s: any): string => {
  const out = (payloads.get(s.spanId) as any)?.output;
  const text = typeof out === 'string' ? out : JSON.stringify(out ?? '');
  return /Address: (\S+)/.exec(text.replace(/\\n/g, '\n'))?.[1] ?? '';
};
let url = '';
let resultsFrom: number | undefined;
let resultsMs = 0;
const late: string[] = [];
tools.forEach((s: any, i: number) => {
  const after = urlOf(s) || url;
  const onResults = /\/flights\/results/.test(after);
  if (onResults && resultsFrom === undefined) resultsFrom = s.startedAt + s.durationMs;
  if (!onResults && resultsFrom !== undefined) {
    resultsMs += s.startedAt - resultsFrom;
    resultsFrom = undefined;
  }
  url = after;
  const next = tools[i + 1];
  if (s.attrs?.effect === 'none' && next && READS.has(next.name) && next.attrs?.effect === 'changed') late.push(`step ${i + 1} ${s.name} said nothing changed; step ${i + 2} ${next.name} found the page changed`);
  console.log(`${String(i + 1).padStart(2)} ${((s.startedAt - tools[0].startedAt) / 1000).toFixed(0).padStart(4)}s ${s.name.padEnd(12)} ${String(s.attrs?.effect ?? '').padEnd(9)} ${s.status === 'ok' ? '' : s.status.toUpperCase() + ' '}${String(s.attrs?.label ?? '').slice(0, 90)}`);
});
if (resultsFrom !== undefined) resultsMs += tools.at(-1).startedAt + tools.at(-1).durationMs - resultsFrom;
console.log(`\nworker steps ${tools.length}, tool errors ${tools.filter((s: any) => s.status === 'error').length}, refused ${tools.filter((s: any) => s.status === 'blocked').length}, results page ${(resultsMs / 1000).toFixed(0)} s`);
console.log(late.length ? `late changes:\n${late.join('\n')}` : 'late changes: none');
