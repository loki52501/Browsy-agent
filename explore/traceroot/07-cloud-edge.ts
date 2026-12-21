// Cloud edge cases: cost cases, a trace sent children-first (as a task waiting on the user would
// be), trace metadata on a child only, and resending a span id with a changed output.
import { writeFileSync } from 'node:fs';
import { call, show } from './lib.ts';
import { randHex, toProtobuf, type SpanIn } from './otlp.ts';

const scope = 'traceroot.browsy-probe';
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function waitFor(traceId: string, spans: number, label: string) {
  const t0 = Date.now();
  for (let i = 0; i < 30; i++) {
    const g = await call('GET', `/traces/${traceId}?fields=full`);
    const n = (g.body as { spans?: unknown[] })?.spans?.length ?? 0;
    if (g.status === 200 && n >= spans) { console.log(`${label}: ${n} spans readable after ${Date.now() - t0} ms`); return g.body as any; }
    await sleep(1500);
  }
  console.log(`${label}: not readable after ${Date.now() - t0} ms`);
}

// 1. cost cases
{
  const traceId = randHex(16), root = randHex(8), t = Date.now() - 10_000;
  const llm = (name: string, attrs: Record<string, string | number | boolean>): SpanIn => ({
    traceId, spanId: randHex(8), parentSpanId: root, name, startMs: t + 10, endMs: t + 900,
    attrs: { 'openinference.span.kind': 'LLM', 'llm.model_name': 'claude-sonnet-4-5', 'llm.token_count.prompt': 1000, 'llm.token_count.completion': 100, ...attrs },
  });
  const spans: SpanIn[] = [
    { traceId, spanId: root, name: 'cost.cases', startMs: t, endMs: t + 5000, attrs: { 'openinference.span.kind': 'AGENT', 'traceroot.environment': 'explore' } },
    llm('net+cache_read', { 'llm.token_count.prompt_details.cache_read': 8000, 'traceroot.llm.usage.input_is_net': true }),
    llm('gross+cache_read', { 'llm.token_count.prompt': 9000, 'llm.token_count.prompt_details.cache_read': 8000 }),
    llm('unpriced-model', { 'llm.model_name': 'acme-local-7b' }),
    llm('reported-cost', { 'llm.cost.total': 0.5 }),
    llm('gpt-4o-gross', { 'llm.model_name': 'gpt-4o' }),
    { traceId, spanId: randHex(8), parentSpanId: root, name: 'notte.session', startMs: t + 1000, endMs: t + 4600,
      attrs: { 'openinference.span.kind': 'TOOL', 'tool.name': 'notte_session', 'llm.cost.total': 0.00001, 'notte.session_id': 'sess-fake-1', 'browsy.task_id': 'task-x' } },
  ];
  show('ingest cost cases', await call('POST', '/traces', { raw: toProtobuf({}, spans, scope) }), 300);
  const body = await waitFor(traceId, spans.length, 'cost cases');
  if (body) for (const s of body.spans) console.log(' ', s.name, s.span_kind, 'in', s.input_tokens, 'out', s.output_tokens, 'cost', s.cost, JSON.stringify(s.usage_details), JSON.stringify(s.cost_details), s.metadata ?? '');
}

// 2. children first, then the root; trace metadata set on a child only
{
  const traceId = randHex(16), root = randHex(8), t = Date.now() - 60_000;
  const child: SpanIn = { traceId, spanId: randHex(8), parentSpanId: root, name: 'browser.click', startMs: t + 100, endMs: t + 800,
    attrs: { 'openinference.span.kind': 'TOOL', 'tool.name': 'click', 'traceroot.trace.metadata': JSON.stringify({ task_id: 'task-inflight' }), 'traceroot.span.metadata': JSON.stringify({ task_id: 'task-inflight', step: 1 }), 'session.id': 'tg-chat-fake-2002:thread-33', 'user.id': 'tg-user-fake-1001' } };
  const wait: SpanIn = { traceId, spanId: randHex(8), parentSpanId: root, name: 'ask_user', startMs: t + 900, endMs: t + 50_000,
    attrs: { 'openinference.span.kind': 'TOOL', 'tool.name': 'ask_user', 'input.value': 'Which branch?', 'output.value': 'Main', 'traceroot.span.metadata': JSON.stringify({ task_id: 'task-inflight', step: 2 }) } };
  show('ingest children only', await call('POST', '/traces', { raw: toProtobuf({}, [child, wait], scope) }), 300);
  const partial = await waitFor(traceId, 2, 'in-flight, children only');
  if (partial) console.log('  partial trace: name', partial.name, 'metadata', partial.metadata, 'session', partial.session_id, 'input', partial.input);
  const list = await call('GET', `/traces?limit=3&filters=${encodeURIComponent(JSON.stringify([{ field: 'metadata', key: 'task_id', op: 'eq', value: 'task-inflight' }]))}`);
  console.log('  list by span metadata while in flight:', (list.body as any)?.meta?.total, JSON.stringify((list.body as any)?.data?.[0]?.metadata_map));
  const rootSpan: SpanIn = { traceId, spanId: root, name: 'browsy.task', startMs: t, endMs: t + 51_000, attrs: { 'openinference.span.kind': 'AGENT', 'input.value': 'in-flight probe', 'output.value': 'done' } };
  show('ingest root', await call('POST', '/traces', { raw: toProtobuf({}, [rootSpan], scope) }), 300);
  await sleep(4000);
  const full = await waitFor(traceId, 3, 'after root');
  if (full) console.log('  final trace: name', full.name, 'metadata', full.metadata, 'session', full.session_id, 'user', full.user_id, 'input', full.input);

  // 3. resend the click span with a changed output and a different name
  const resent: SpanIn = { ...child, name: 'browser.click.v2', attrs: { ...child.attrs, 'output.value': 'resent-output' } };
  show('resend child', await call('POST', '/traces', { raw: toProtobuf({}, [resent], scope) }), 300);
  await sleep(6000);
  const after = await call('GET', `/traces/${traceId}?fields=full`);
  const spans = (after.body as any).spans as any[];
  console.log('  after resend: span count', spans.length, spans.map(s => `${s.name}:${s.output ?? ''}`).join(' | '));
  writeFileSync('F:/browsy_agent_1/explore/traceroot/out/inflight-final.json', JSON.stringify(after.body, null, 1));
}
