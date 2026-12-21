// Builds the two fake Browsy traces, writes them to out/, and unless --dry sends them and polls
// until each is readable, by trace id and by our task id in metadata.
// Usage: node 03-send-and-read.ts [--dry]
import { mkdirSync, writeFileSync } from 'node:fs';
import { toProtobuf, toJson } from './otlp.ts';
import { buildSpans, loopingTask, normalTask, traceIdFor } from './fake-task.ts';

const dry = process.argv.includes('--dry');
const tag = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
const tasks = [normalTask(tag), loopingTask(tag)];
const now = Date.now();
const resource = { 'service.name': 'browsy-explore', 'browsy.resource_marker': 'resource-probe' };
const out = 'F:/browsy_agent_1/explore/traceroot/out';
mkdirSync(out, { recursive: true });

const batches = tasks.map((t, i) => {
  const spans = buildSpans(t, now - 120_000 + i * 1000);
  const pb = toProtobuf(resource, spans);
  writeFileSync(`${out}/${t.taskId}.pb`, pb);
  writeFileSync(`${out}/${t.taskId}.otlp.json`, JSON.stringify(toJson(resource, spans), null, 1));
  console.log(`${t.taskId} trace ${traceIdFor(t.taskId)} spans ${spans.length} protobuf ${pb.length} B`);
  return { t, pb };
});
writeFileSync(`${out}/last-run.json`, JSON.stringify(tasks.map(t => ({ taskId: t.taskId, traceId: traceIdFor(t.taskId) }))));
if (dry) process.exit(0);

const { call, show } = await import('./lib.ts');
for (const { t, pb } of batches) {
  const sent = Date.now();
  const r = await call('POST', '/traces', { raw: pb });
  show(`ingest ${t.taskId}`, r);
  if (r.status !== 200) continue;
  const id = traceIdFor(t.taskId);
  for (let i = 0; i < 40; i++) {
    const g = await call('GET', `/traces/${id}?fields=full`);
    const n = (g.body as { spans?: unknown[] })?.spans?.length ?? 0;
    if (g.status === 200 && n >= 8) {
      console.log(`readable by trace id with ${n} spans after ${Date.now() - sent} ms (${i + 1} polls)`);
      writeFileSync(`${out}/${t.taskId}.readback.json`, JSON.stringify(g.body, null, 1));
      break;
    }
    await new Promise(res => setTimeout(res, 2000));
  }
  const filters = encodeURIComponent(JSON.stringify([{ field: 'metadata', key: 'task_id', op: '=', value: t.taskId }]));
  show('list by metadata task_id', await call('GET', `/traces?limit=5&filters=${filters}`), 2000);
  show('search_query by session', await call('GET', `/traces?limit=5&search_query=${encodeURIComponent(t.sessionId)}`), 1200);
}
