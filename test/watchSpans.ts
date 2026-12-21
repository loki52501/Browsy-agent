// Builders for the watch tests: spans as CATScan stores them, and whole runs written to a store.
import { randomUUID } from 'node:crypto';
import type { TaskId } from '../src/contracts.ts';
import { SPAN_KINDS, type SpanRecord } from '../src/monitor/model.ts';
import type { TelemetryStore } from '../src/monitor/store/TelemetryStore.ts';

export const T0 = Date.UTC(2026, 11, 21, 9, 0, 0);

export function span(over: Partial<SpanRecord> & Pick<SpanRecord, 'kind'>): SpanRecord {
  return {
    spanId: randomUUID(),
    traceId: 'task-1',
    parentSpanId: null,
    layer: SPAN_KINDS[over.kind],
    name: over.kind,
    agent: 'Dune seats',
    phase: 'answer',
    status: 'ok',
    error: null,
    startedAt: T0,
    durationMs: 100,
    selfMs: 100,
    model: null,
    providerId: null,
    tokens: null,
    costUsd: null,
    site: null,
    attrs: {},
    hasPayload: false,
    ...over,
  };
}

/** A click that did nothing, or whatever `attrs` says it did. */
export function step(traceId: string, attrs: Record<string, unknown> = {}, over: Partial<SpanRecord> = {}): SpanRecord {
  return span({ kind: 'tool', traceId, name: 'click', site: 'films.test', attrs: { ok: true, effect: 'none', label: 'button "Next"', ...attrs }, ...over });
}

export type RunShape = { task: string; site?: string; job?: string; steps: number; tokensPerStep?: number; msPerStep?: number; status?: SpanRecord['status']; agent?: string };

/** One agent's run: a task span, and under it a turn with a model call and a tool step, `steps` times. */
export function runSpans(shape: RunShape): SpanRecord[] {
  const { task, site = 'films.test', steps, tokensPerStep = 1000, msPerStep = 1000, status = 'ok', agent = 'Dune seats' } = shape;
  const root = span({ kind: 'task', traceId: task, name: agent, agent, status, durationMs: steps * msPerStep, selfMs: 0, attrs: { ...(shape.job ? { job: shape.job } : {}), outcome: status === 'ok' ? 'done' : 'failed' } });
  const out = [root];
  for (let i = 0; i < steps; i++) {
    const at = T0 + i * msPerStep;
    const turn = span({ kind: 'turn', traceId: task, agent, parentSpanId: root.spanId, startedAt: at, durationMs: msPerStep, selfMs: 0 });
    const llm = span({
      kind: 'llm', traceId: task, agent, parentSpanId: turn.spanId, startedAt: at, durationMs: msPerStep / 2, selfMs: msPerStep / 2,
      tokens: { input: tokensPerStep, output: 0, cacheRead: 0, cacheWrite: 0 },
    });
    const failedLast = status !== 'ok' && i === steps - 1;
    const tool = span({
      kind: 'tool', traceId: task, agent, parentSpanId: turn.spanId, name: 'click', site, startedAt: at + msPerStep / 2, durationMs: msPerStep / 2, selfMs: msPerStep / 2,
      status: failedLast ? 'error' : 'ok', error: failedLast ? 'timeout: the page did not answer' : null,
      attrs: { step: i + 1, ok: !failedLast, effect: 'changed', label: `link "Page ${i + 1}"` },
    });
    out.push(turn, llm, tool);
  }
  return out;
}

export async function writeRun(store: TelemetryStore, shape: RunShape): Promise<{ task: TaskId; spans: SpanRecord[] }> {
  const spans = runSpans(shape);
  await store.write({ spans, payloads: [], metrics: [] });
  return { task: shape.task as TaskId, spans };
}
