// Cloud checks on the traces 03-send-and-read.ts sent: filters, read shapes, what ingest kept and
// dropped (SQL), sessions, findings, and what the API key may write.
import { readFileSync, writeFileSync } from 'node:fs';
import { call, show } from './lib.ts';

const runs: { taskId: string; traceId: string }[] = JSON.parse(readFileSync('F:/browsy_agent_1/explore/traceroot/out/last-run.json', 'utf8'));
const [a, b] = runs;
const q = (f: unknown) => encodeURIComponent(JSON.stringify(f));

// Filters
show('filter metadata eq task_id', await call('GET', `/traces?limit=5&filters=${q([{ field: 'metadata', key: 'task_id', op: 'eq', value: a.taskId }])}`), 600);
show('filter metadata contains site', await call('GET', `/traces?limit=5&filters=${q([{ field: 'metadata', key: 'site', op: 'contains', value: 'shop.example' }])}`), 600);
show('filter span-level metadata effect=none', await call('GET', `/traces?limit=5&filters=${q([{ field: 'metadata', key: 'effect', op: 'eq', value: 'none' }])}`), 600);
show('filter errors gte 1', await call('GET', `/traces?limit=5&filters=${q([{ field: 'errors', op: 'gte', value: 1 }])}`), 400);
show('filter by user_id', await call('GET', `/traces?limit=5&user_id=tg-user-fake-1001`), 300);
show('filter-values environment', await call('GET', `/traces/filter-values/environment`));
show('filter-values model_name', await call('GET', `/traces/filter-values/model_name`));

// Shapes: skeleton vs full
const sk = await call('GET', `/traces/${a.traceId}`);
writeFileSync('F:/browsy_agent_1/explore/traceroot/out/readback-skeleton.json', JSON.stringify(sk.body, null, 1));
show('get skeleton (first 2500 chars)', sk, 2500);
const ex = await call('GET', `/traces/${a.traceId}/export`);
writeFileSync('F:/browsy_agent_1/explore/traceroot/out/readback-export.json', JSON.stringify(ex.body, null, 1));
show('export keys', { ...ex, body: Object.keys((ex.body as object) ?? {}) });

// Sessions
show('sessions list', await call('GET', `/sessions?limit=5`), 1500);
show('session get', await call('GET', `/sessions/${encodeURIComponent('tg-chat-fake-2002:thread-31')}`), 1500);

// What ingest kept: SQL over spans and traces
const sql = async (label: string, query: string) => show(label, await call('POST', '/sql', { json: { query, parameters: { a: a.traceId, b: b.traceId } } }), 4000);
await sql('spans of trace a', `SELECT name, span_kind, status, error_type, model_name, input_tokens, output_tokens, cost, duration_ms, metadata FROM spans WHERE trace_id = {a:String} ORDER BY span_start_time`);
await sql('trace rows', `SELECT trace_id, name, user_id, session_id, environment, metadata FROM traces WHERE trace_id IN ({a:String}, {b:String})`);
await sql('any trace of the resource marker or tags or events', `SELECT count() AS n FROM spans WHERE (positionCaseInsensitive(ifNull(metadata,''), 'resource-probe') > 0 OR positionCaseInsensitive(ifNull(metadata,''), 'tag-probe') > 0 OR positionCaseInsensitive(ifNull(metadata,''), 'browsy.anomaly') > 0 OR positionCaseInsensitive(ifNull(metadata,''), 'kept-or-dropped') > 0) AND trace_id IN ({a:String}, {b:String})`);
await sql('metadata map key on spans', `SELECT name, metadata['effect'] AS effect, metadata['browsy_step'] AS step FROM spans WHERE trace_id = {b:String} ORDER BY span_start_time`);

// Findings and detectors
show('finding by trace a', await call('GET', `/detectors/traces/${a.traceId}/finding`));
show('findings list', await call('GET', `/detectors/findings?limit=5`));
show('detectors list', await call('GET', `/detectors?limit=20`));
show('create detector with API key', await call('POST', '/detectors', { json: {
  project_id: 'a186528c-ea58-4d2d-bc60-99be38a143e2', name: 'browsy-explore repeated action', template: 'blank',
  prompt: 'Flag the trace if the agent ran the same browser action (same tool and target) three or more times in a row and metadata effect is "none" each time.',
  sample_rate: 100, enable_rca: false } }));
show('loops create with API key', await call('POST', '/loops', { json: { project_id: 'a186528c-ea58-4d2d-bc60-99be38a143e2', name: 'x', instructions: 'x', schedule: { kind: 'interval', interval_hours: 24 } } }));

// Labels and scores
show('label with API key (label not created in console)', await call('POST', '/labels', { json: { trace_id: a.traceId, author_id: 'tg-user-fake-1001', value: 'user_corrected', idempotency_key: `explore-${a.traceId}` } }));
show('labels list', await call('GET', `/labels?trace_id=${a.traceId}`));
show('evaluations list', await call('GET', `/evaluations?limit=5`), 600);
show('signals list', await call('GET', `/signals?limit=5`), 600);
