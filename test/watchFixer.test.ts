import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Agent, AgentSpec, Flag, Session, SessionEvent, SessionId, SessionResult, TaskId } from '../src/contracts.ts';
import { createMemoryTelemetry } from '../src/monitor/store/memory.ts';
import type { TelemetryStore } from '../src/monitor/store/TelemetryStore.ts';
import { createFixer, FixerFailed } from '../src/watch/fixer.ts';
import { newFlag } from '../src/watch/monitor.ts';
import { catscanTraces } from '../src/watch/traces.ts';
import { runSpans, span, T0 } from './watchSpans.ts';

type Script = {
  /** What the agent answers; absent: it never answers. */
  result?: SessionResult;
  /** Events it gives before answering, one every `everyMs`. */
  events?: number;
  everyMs?: number;
};

/** An agent that follows a script instead of a model. It records what it was started with and whether it was cancelled. */
function scriptedAgent(script: Script): { agent: Agent; inputs: string[]; cancelled: () => number } {
  const inputs: string[] = [];
  let cancelled = 0;
  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
  const agent = {
    spec: { name: 'fixer' } as AgentSpec,
    start(input: string): Session {
      inputs.push(input);
      const id = 'fixer-1' as SessionId;
      const working = (async () => {
        for (let i = 0; i < (script.events ?? 0); i++) await sleep(script.everyMs ?? 0);
      })();
      const session = {
        id,
        cancel: () => void cancelled++,
        async *events(): AsyncIterable<SessionEvent> {
          for (let i = 0; i < (script.events ?? 0); i++) {
            await sleep(script.everyMs ?? 0);
            yield { type: 'warning', session: id, note: `step ${i}` };
          }
        },
        result: async (): Promise<SessionResult> => {
          await working;
          return script.result ?? new Promise<SessionResult>(() => undefined);
        },
      };
      return session as unknown as Session;
    },
    asTool: () => {
      throw new Error('not used');
    },
  } as Agent;
  return { agent, inputs, cancelled: () => cancelled };
}

const answer = (diagnosis: Record<string, unknown>): SessionResult => ({ kind: 'done', answer: `Here is my diagnosis:\n${JSON.stringify(diagnosis)}` });

/** A run on films.test that clicked the same button three times, with the flag a monitor would raise for it. */
async function loopingRun(store: TelemetryStore, extra: Parameters<typeof span>[0][] = []): Promise<Flag> {
  const spans = runSpans({ task: 'task-loop', steps: 3 });
  const steps = spans.filter((s) => s.kind === 'tool');
  for (const s of steps) s.attrs = { ok: true, effect: 'none', label: 'button "Next showings"' };
  const more = extra.map((over) => span({ traceId: 'task-loop', parentSpanId: spans[0]!.spanId, startedAt: T0 + 10, ...over }));
  await store.write({
    spans: [...spans, ...more],
    payloads: [{ spanId: steps[2]!.spanId, traceId: 'task-loop', input: { tool: 'click', ref: 'e7' }, output: { ok: true }, inputBytes: 20, outputBytes: 10 }],
    metrics: [],
  });
  return newFlag({ task: 'task-loop' as TaskId, site: 'films.test', kind: 'loop', severity: 'high', evidence: steps.map((s) => s.spanId) });
}

test('the fixer hands the whole run to its agent and turns the answer into a proposed fix', async () => {
  const store = createMemoryTelemetry();
  const flag = await loopingRun(store);
  const { agent, inputs } = scriptedAgent({
    result: answer({ kind: 'site_note', what: 'The Next showings button does nothing until a date is picked.', change: 'On films.test pick a date before pressing Next showings.', coreGap: false }),
  });
  const fixer = createFixer({ agent, traces: catscanTraces(store) });

  const fix = await fixer.propose(flag);
  assert.match(fix.id, /^fix-/);
  assert.deepEqual({ ...fix, id: '' }, {
    id: '',
    flag: flag.id,
    kind: 'site_note',
    what: 'The Next showings button does nothing until a date is picked.',
    change: 'On films.test pick a date before pressing Next showings.',
    status: 'proposed',
  });

  assert.equal(inputs.length, 1, 'one agent session per flag');
  const read = inputs[0]!;
  assert.match(read, /loop/);
  assert.match(read, /films\.test/);
  assert.equal(read.match(/button "Next showings"/g)?.length, 3, 'every step of the run is in what the agent reads');
  assert.equal(read.match(/<- flagged/g)?.length, 3);
  assert.match(read, /"ref":"e7"/, 'with the input of a flagged step');
});

test('collect: evidence is the run, its core failures, and the text; a task with no trace still gives evidence', async () => {
  const store = createMemoryTelemetry();
  const flag = await loopingRun(store, [{ kind: 'llm', status: 'error', error: 'HTTP 500 from the endpoint' }]);
  const fixer = createFixer({ agent: scriptedAgent({}).agent, traces: catscanTraces(store) });

  const evidence = await fixer.collect(flag);
  assert.equal(evidence.run?.summary.traceId, 'task-loop');
  assert.deepEqual(evidence.coreFailures.map((s) => s.error), ['HTTP 500 from the endpoint']);
  assert.match(evidence.text, /HTTP 500 from the endpoint/);

  const none = await fixer.collect(newFlag({ task: 'no-trace' as TaskId, kind: 'stall', severity: 'low', evidence: [] }));
  assert.equal(none.run, null);
  assert.deepEqual(none.coreFailures, []);
  assert.match(none.text, /Nothing was recorded/);
});

test('a recipe is never proposed over a gap in the core', async () => {
  const tool = { kind: 'recipe', what: 'Finding showings takes nine clicks.', change: 'films_showings(date): open the calendar, pick the date, read the list.' };

  // The run is clean and the agent sees no core gap: the recipe stands.
  const clean = createMemoryTelemetry();
  const cleanFlag = await loopingRun(clean);
  const kept = await createFixer({ agent: scriptedAgent({ result: answer({ ...tool, coreGap: false }) }).agent, traces: catscanTraces(clean) }).propose(cleanFlag);
  assert.equal(kept.kind, 'recipe');
  assert.equal(kept.change, tool.change);

  // The agent itself says the core should have handled it.
  const admitted = await createFixer({ agent: scriptedAgent({ result: answer({ ...tool, coreGap: true }) }).agent, traces: catscanTraces(clean) }).propose(cleanFlag);
  assert.equal(admitted.kind, 'bug_report');
  assert.match(admitted.change, /films_showings/, 'the recipe idea is kept in the report');

  // The agent sees no gap, but a core step failed in our own code during the run.
  const broken = createMemoryTelemetry();
  const brokenFlag = await loopingRun(broken, [{ kind: 'tool', name: 'click', status: 'error', error: 'js_error: cannot read properties of null', attrs: { ok: false, errorClass: 'js_error', label: 'button "Next showings"' } }]);
  const overruled = await createFixer({ agent: scriptedAgent({ result: answer({ ...tool, coreGap: false }) }).agent, traces: catscanTraces(broken) }).propose(brokenFlag);
  assert.equal(overruled.kind, 'bug_report');
  assert.match(overruled.change, /js_error/);

  // A click on a ref that is gone fails in the engine too, slow or fast; that is the agent's mistake, not the core's.
  const stale = createMemoryTelemetry();
  const staleFlag = await loopingRun(stale, [{ kind: 'engine', name: 'act', status: 'error', error: 'stale_ref', attrs: { action: 'click' } }]);
  assert.equal((await createFixer({ agent: scriptedAgent({ result: answer({ ...tool, coreGap: false }) }).agent, traces: catscanTraces(stale) }).propose(staleFlag)).kind, 'recipe');
  const crashed = createMemoryTelemetry();
  const crashedFlag = await loopingRun(crashed, [{ kind: 'engine', name: 'act', status: 'error', error: 'js_error', attrs: { action: 'click' } }]);
  assert.equal((await createFixer({ agent: scriptedAgent({ result: answer({ ...tool, coreGap: false }) }).agent, traces: catscanTraces(crashed) }).propose(crashedFlag)).kind, 'bug_report');

  // A site note is not a way around the core, so it is left alone even then.
  const note = await createFixer({ agent: scriptedAgent({ result: answer({ kind: 'site_note', what: 'w', change: 'c', coreGap: false }) }).agent, traces: catscanTraces(broken) }).propose(brokenFlag);
  assert.equal(note.kind, 'site_note');
});

test('the agent\'s structured output is read before its text', async () => {
  const store = createMemoryTelemetry();
  const flag = await loopingRun(store);
  const result: SessionResult = { kind: 'done', answer: 'done', data: { kind: 'bug_report', what: 'Click reports ok on a covered button.', change: 'Make click report what it hit.', coreGap: true } };
  const fix = await createFixer({ agent: scriptedAgent({ result }).agent, traces: catscanTraces(store) }).propose(flag);
  assert.equal(fix.kind, 'bug_report');
  assert.equal(fix.change, 'Make click report what it hit.');
});

test('no fix comes from an agent that fails, or answers something that is not a diagnosis', async () => {
  const store = createMemoryTelemetry();
  const flag = await loopingRun(store);
  const propose = (result: SessionResult) => createFixer({ agent: scriptedAgent({ result }).agent, traces: catscanTraces(store) }).propose(flag);
  const reason = (expected: FixerFailed['reason']) => (err: unknown) => err instanceof FixerFailed && err.reason === expected;

  await assert.rejects(propose({ kind: 'failed', error: 'the model endpoint is down' }), reason('no_answer'));
  await assert.rejects(propose({ kind: 'stopped', by: 'you' }), reason('no_answer'));
  await assert.rejects(propose({ kind: 'done', answer: 'I think the site is slow.' }), reason('bad_answer'));
  await assert.rejects(propose(answer({ kind: 'rewrite_everything', what: 'w', change: 'c' })), reason('bad_answer'));
  await assert.rejects(propose(answer({ kind: 'site_note', what: 'w', change: '' })), reason('bad_answer'));
});

test('a fixer that goes silent is stopped; one that keeps working is left alone however long it takes', async () => {
  const store = createMemoryTelemetry();
  const flag = await loopingRun(store);

  const silent = scriptedAgent({});
  await assert.rejects(createFixer({ agent: silent.agent, traces: catscanTraces(store), stuckMs: 60 }).propose(flag), (err: unknown) => err instanceof FixerFailed && err.reason === 'stuck');
  assert.equal(silent.cancelled(), 1);

  // Eight events 40 ms apart: 320 ms of work, never 150 ms of silence.
  const busy = scriptedAgent({ events: 8, everyMs: 40, result: answer({ kind: 'site_note', what: 'w', change: 'c', coreGap: false }) });
  const fix = await createFixer({ agent: busy.agent, traces: catscanTraces(store), stuckMs: 150 }).propose(flag);
  assert.equal(fix.kind, 'site_note');
  assert.equal(busy.cancelled(), 0);
});
