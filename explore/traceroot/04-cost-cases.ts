// Edge cases for cost and metadata, run through TraceRoot's transform by verify_transform.py:
// cache tokens with and without input_is_net, an unpriced model, a reported tool cost (Notte),
// and a span whose extra attributes are not wrapped in traceroot.span.metadata.
import { writeFileSync } from 'node:fs';
import { randHex, toProtobuf, type SpanIn } from './otlp.ts';

const traceId = randHex(16);
const root = randHex(8);
const t = Date.now() - 10_000;
const llm = (name: string, attrs: Record<string, string | number | boolean>): SpanIn => ({
  traceId, spanId: randHex(8), parentSpanId: root, name, startMs: t + 10, endMs: t + 900,
  attrs: { 'openinference.span.kind': 'LLM', 'llm.model_name': 'claude-sonnet-4-5', 'llm.token_count.prompt': 1000, 'llm.token_count.completion': 100, ...attrs },
});
const spans: SpanIn[] = [
  { traceId, spanId: root, name: 'cost.cases', startMs: t, endMs: t + 5000, attrs: { 'openinference.span.kind': 'AGENT' } },
  llm('net+cache_read', { 'llm.token_count.prompt_details.cache_read': 8000, 'traceroot.llm.usage.input_is_net': true }),
  llm('gross+cache_read', { 'llm.token_count.prompt': 9000, 'llm.token_count.prompt_details.cache_read': 8000 }),
  llm('unpriced-model', { 'llm.model_name': 'acme-local-7b' }),
  llm('reported-cost', { 'llm.cost.total': 0.5 }),
  { traceId, spanId: randHex(8), parentSpanId: root, name: 'notte.session', startMs: t + 1000, endMs: t + 4600,
    attrs: { 'openinference.span.kind': 'TOOL', 'tool.name': 'notte_session', 'llm.cost.total': 0.00001, 'notte.session_id': 'sess-fake-1', 'browsy.task_id': 'task-x', 'llm.provider': 'notte' } },
];
writeFileSync('F:/browsy_agent_1/explore/traceroot/out/cost-cases.pb', toProtobuf({}, spans, 'traceroot.browsy-probe'));
console.log('wrote out/cost-cases.pb', traceId);
