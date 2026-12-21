// Builds fake Browsy tasks as OTLP spans, shaped like the EventBody log in src/contracts.ts.
// All data is invented: no real people, chats or credentials.
import { createHash } from 'node:crypto';
import type { Attrs, SpanIn } from './otlp.ts';
import { randHex } from './otlp.ts';

/** Our task id decides the trace id, so a trace can be fetched by task id with no lookup table. */
export const traceIdFor = (taskId: string) => createHash('sha256').update(taskId).digest('hex').slice(0, 32);

type Step =
  | { kind: 'model'; ms: number; model: string; input: number; output: number; prompt: string; text: string; calls?: unknown[] }
  | { kind: 'action'; ms: number; tool: string; target: string; args: Record<string, unknown>; ok: boolean; effect: string; output?: string; errorClass?: string; message?: string; urlAfter: string }
  | { kind: 'ask'; ms: number; question: string; answer: string }
  | { kind: 'anomaly'; type: string; severity: string; evidence: Record<string, unknown>; remedy: string };

export type FakeTask = { taskId: string; title: string; request: string; answer: string; userId: string; sessionId: string; site: string; steps: Step[] };

export function buildSpans(t: FakeTask, startMs: number): SpanIn[] {
  const traceId = traceIdFor(t.taskId);
  const rootId = randHex(8);
  const spans: SpanIn[] = [];
  let clock = startMs + 20;
  let stepNo = 0;
  const rootEvents: SpanIn['events'] = [];
  const anomalies: unknown[] = [];

  for (const s of t.steps) {
    if (s.kind === 'anomaly') {
      // Two ways to carry an anomaly; the probe checks which one survives ingest.
      rootEvents.push({ name: 'browsy.anomaly', timeMs: clock, attrs: { 'anomaly.type': s.type, 'anomaly.severity': s.severity, 'anomaly.remedy': s.remedy } });
      anomalies.push({ step: stepNo, type: s.type, severity: s.severity, remedy: s.remedy });
      spans.push({
        traceId, spanId: randHex(8), parentSpanId: rootId, name: `anomaly.${s.type}`, startMs: clock, endMs: clock + 1,
        attrs: { 'openinference.span.kind': 'CHAIN', 'traceroot.span.metadata': JSON.stringify({ browsy_step: stepNo, anomaly_type: s.type, severity: s.severity, remedy: s.remedy, evidence: s.evidence }) },
      });
      continue;
    }
    stepNo++;
    const base = { traceId, spanId: randHex(8), parentSpanId: rootId, startMs: clock, endMs: clock + s.ms };
    clock += s.ms + 15;
    if (s.kind === 'model') {
      spans.push({
        ...base, name: 'model.complete', kind: 3,
        attrs: {
          'openinference.span.kind': 'LLM',
          'llm.model_name': s.model,
          'llm.provider': 'anthropic',
          'llm.token_count.prompt': s.input,
          'llm.token_count.completion': s.output,
          'traceroot.llm.usage.input_is_net': true,
          'input.value': s.prompt,
          'output.value': JSON.stringify({ text: s.text, calls: s.calls ?? [] }),
          'traceroot.span.metadata': JSON.stringify({ browsy_step: stepNo, endpoint: 'anthropic-main', stop: s.calls?.length ? 'tool' : 'end' }),
        },
      });
    } else if (s.kind === 'action') {
      spans.push({
        ...base, name: `browser.${s.tool}`,
        attrs: {
          'openinference.span.kind': 'TOOL',
          'tool.name': s.tool,
          'input.value': JSON.stringify({ tool: s.tool, ...s.args }),
          'output.value': JSON.stringify(s.ok ? { ok: true, output: s.output } : { ok: false, errorClass: s.errorClass, message: s.message }),
          'traceroot.span.metadata': JSON.stringify({ browsy_step: stepNo, target: s.target, effect: s.effect, url_after: s.urlAfter, mutating: s.tool !== 'snapshot' }),
        },
        ...(s.ok ? { status: { code: 1 as const } } : {
          status: { code: 2 as const, message: s.message },
          events: [{ name: 'exception', timeMs: base.endMs, attrs: { 'exception.type': s.errorClass ?? 'unknown', 'exception.message': s.message ?? '' } }],
        }),
      });
    } else {
      spans.push({
        ...base, name: 'ask_user',
        attrs: {
          'openinference.span.kind': 'TOOL',
          'tool.name': 'ask_user',
          'input.value': s.question,
          'output.value': s.answer,
          'traceroot.span.metadata': JSON.stringify({ browsy_step: stepNo, waited_ms: s.ms, channel: 'telegram' }),
        },
      });
    }
  }

  const traceMeta = { task_id: t.taskId, title: t.title, site: t.site, channel: 'telegram', browser: 'notte', outcome: 'done' };
  spans.unshift({
    traceId, spanId: rootId, name: 'browsy.task', startMs, endMs: clock + 10,
    attrs: {
      'openinference.span.kind': 'AGENT',
      'agent.name': 'browsy',
      'input.value': t.request,
      'output.value': t.answer,
      'session.id': t.sessionId,
      'user.id': t.userId,
      'traceroot.environment': 'explore',
      'traceroot.trace.metadata': JSON.stringify(traceMeta),
      'traceroot.span.metadata': JSON.stringify({ ...traceMeta, steps: stepNo, anomalies }),
      'browsy.unknown_attr': 'kept-or-dropped?',
      'traceroot.trace.tags': ['explore', 'tag-probe'],
      'traceroot.span.tags': ['root-tag-probe'],
    },
    events: rootEvents,
    status: { code: 1 },
  });
  return spans;
}

const M = 'claude-sonnet-4-5';

/** A normal task: 3 model calls, 3 browser actions (one fails), one question to the user. */
export function normalTask(runTag: string): FakeTask {
  return {
    taskId: `task-explore-${runTag}-a`,
    title: 'Library hours',
    request: 'What time does the Example Town library close on Saturday?',
    answer: 'The Example Town library closes at 5 pm on Saturday.',
    userId: 'tg-user-fake-1001',
    sessionId: 'tg-chat-fake-2002:thread-31',
    site: 'library.example.org',
    steps: [
      { kind: 'model', ms: 1840, model: M, input: 2150, output: 96, prompt: 'system: You are Browsy...\nuser: What time does the Example Town library close on Saturday?', text: 'I will open the library site.', calls: [{ id: 'c1', name: 'navigate', args: { url: 'https://library.example.org' } }] },
      { kind: 'action', ms: 2300, tool: 'navigate', target: 'https://library.example.org', args: { url: 'https://library.example.org' }, ok: true, effect: 'navigated', urlAfter: 'https://library.example.org/' },
      { kind: 'model', ms: 1420, model: M, input: 4310, output: 71, prompt: '[observation: home page, 41 elements]', text: 'Clicking the Hours link.', calls: [{ id: 'c2', name: 'click', args: { ref: 'e17' } }] },
      { kind: 'action', ms: 900, tool: 'click', target: 'e17 link "Hours"', args: { ref: 'e17' }, ok: false, effect: 'none', errorClass: 'ElementNotFound', message: 'ref e17 is not on the page any more', urlAfter: 'https://library.example.org/' },
      { kind: 'ask', ms: 41000, question: 'There are two branches, Main and East. Which one?', answer: 'Main' },
      { kind: 'model', ms: 1610, model: M, input: 4890, output: 120, prompt: '[observation + user said: Main]', text: 'Opening the Main branch page.', calls: [{ id: 'c3', name: 'click', args: { ref: 'e22' } }] },
      { kind: 'action', ms: 1100, tool: 'click', target: 'e22 link "Main branch"', args: { ref: 'e22' }, ok: true, effect: 'navigated', output: 'Sat 9am-5pm', urlAfter: 'https://library.example.org/main' },
    ],
  };
}

/** A task that loops: the same click three times with no effect, then the supervisor flags it. */
export function loopingTask(runTag: string): FakeTask {
  const click = (i: number): Step => ({ kind: 'action', ms: 700 + i * 10, tool: 'click', target: 'e9 button "Show more"', args: { ref: 'e9' }, ok: true, effect: 'none', urlAfter: 'https://shop.example.net/list' });
  const think = (i: number): Step => ({ kind: 'model', ms: 1300, model: M, input: 3000 + i * 400, output: 60, prompt: '[observation: product list, unchanged]', text: 'Clicking Show more to load the rest.', calls: [{ id: `c${i}`, name: 'click', args: { ref: 'e9' } }] });
  return {
    taskId: `task-explore-${runTag}-b`,
    title: 'Cheapest kettle',
    request: 'Find the cheapest kettle on shop.example.net',
    answer: 'I could not load the full list; the cheapest kettle I saw is 19.99.',
    userId: 'tg-user-fake-1001',
    sessionId: 'tg-chat-fake-2002:thread-32',
    site: 'shop.example.net',
    steps: [think(1), click(1), think(2), click(2), think(3), click(3),
      { kind: 'anomaly', type: 'loop', severity: 'high', evidence: { sig: 'click:e9', repeats: 3, fpAfter: 'fp-77' }, remedy: 'course_correct' }],
  };
}
