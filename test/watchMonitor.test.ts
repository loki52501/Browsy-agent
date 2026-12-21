import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { Session, SessionId, SessionStatus, TaskId, TraceSource } from '../src/contracts.ts';
import { createMemoryTelemetry } from '../src/monitor/store/memory.ts';
import { openBaselines } from '../src/watch/baseline.ts';
import { createWatchMonitor, newFlag } from '../src/watch/monitor.ts';
import { catscanTraces } from '../src/watch/traces.ts';
import { span, step, writeRun } from './watchSpans.ts';

const dirs: string[] = [];
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'browsy-watch-'));
  dirs.push(dir);
  return dir;
};
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** Only what the monitor may touch of a session: its status and `send`. */
function fakeSession(status: SessionStatus): { session: Session; sent: string[] } {
  const sent: string[] = [];
  const session = { id: 'sess-1' as SessionId, status: () => status, send: (message: string) => void sent.push(message) } as unknown as Session;
  return { session, sent };
}

function setup(opts: { sessions?: (id: SessionId) => Session | undefined; traces?: TraceSource; file?: string } = {}) {
  const store = createMemoryTelemetry();
  const baselines = openBaselines();
  const monitor = createWatchMonitor({ traces: opts.traces ?? catscanTraces(store), baselines, sessions: opts.sessions, file: opts.file });
  return { store, baselines, monitor };
}

test('watch: the same action three times with no change is flagged as a loop, once, and the working session is told', async () => {
  const { session, sent } = fakeSession('working');
  const { monitor } = setup({ sessions: (id) => (id === 'sess-1' ? session : undefined) });
  const clicks = [1, 2, 3, 4, 5].map(() => step('task-loop', { session: 'sess-1' }));

  monitor.watch(clicks[0]);
  monitor.watch(clicks[1]);
  await monitor.idle();
  assert.deepEqual(monitor.flags(), [], 'two repeats are not a loop yet');

  monitor.watch(clicks[2]);
  assert.deepEqual(monitor.flags(), [], 'watch returns before the step is looked at');
  await monitor.idle();
  const [flag, ...rest] = monitor.flags();
  assert.deepEqual(rest, []);
  assert.ok(flag);
  assert.equal(flag.kind, 'loop');
  assert.equal(flag.task, 'task-loop');
  assert.equal(flag.site, 'films.test');
  assert.equal(flag.status, 'open');
  assert.deepEqual(flag.evidence, clicks.slice(0, 3).map((s) => s.spanId));
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /button "Next"/);

  monitor.watch(clicks[3]);
  monitor.watch(clicks[4]);
  await monitor.idle();
  assert.equal(monitor.flags().length, 1, 'the same loop is not flagged again');
  assert.equal(sent.length, 1);
});

test('watch: steps that move the page, and steps that do not say what they did, raise nothing', async () => {
  const { monitor } = setup();
  for (let i = 0; i < 12; i++) monitor.watch(step('task-fine', { effect: 'changed' }));
  for (let i = 0; i < 12; i++) monitor.watch(span({ kind: 'tool', traceId: 'task-bare', name: 'click', attrs: {} }));
  await monitor.idle();
  assert.deepEqual(monitor.flags(), []);
});

test('watch: three failed steps in a row are an error flag; eight steps that change nothing are a stall', async () => {
  const { monitor } = setup();
  for (let i = 0; i < 3; i++) monitor.watch(step('task-err', { ok: false, errorClass: 'timeout', label: `link "${i}"` }, { status: 'error' }));
  for (let i = 0; i < 8; i++) monitor.watch(step('task-stall', { label: `link "${i}"` }));
  await monitor.idle();
  const kinds = new Map(monitor.flags().map((f) => [f.task as string, f]));
  assert.equal(kinds.get('task-err')?.kind, 'error');
  assert.equal(kinds.get('task-err')?.evidence.length, 3);
  assert.equal(kinds.get('task-stall')?.kind, 'stall');
  assert.equal(monitor.flags().length, 2);
});

test('watch: two agents of one task are judged apart, and a note never starts a turn on an idle session', async () => {
  const { session, sent } = fakeSession('idle');
  const { monitor } = setup({ sessions: () => session });
  // Alternating agents: neither repeats three times in a row within its own steps until the last one.
  for (let i = 0; i < 2; i++) {
    monitor.watch(step('task-two', { session: 'sess-1' }, { agent: 'A' }));
    monitor.watch(step('task-two', { session: 'sess-1' }, { agent: 'B' }));
  }
  await monitor.idle();
  assert.deepEqual(monitor.flags(), []);
  monitor.watch(step('task-two', { session: 'sess-1' }, { agent: 'A' }));
  await monitor.idle();
  assert.equal(monitor.flags().length, 1);
  assert.deepEqual(sent, [], 'send would start a turn on an idle session');
});

test('judge: a run far over what its site and job usually take is flagged; a usual run is not', async () => {
  const { store, monitor, baselines } = setup();
  for (const task of ['u1', 'u2', 'u3']) {
    const { task: id } = await writeRun(store, { task, job: 'seats', steps: 4, tokensPerStep: 1000, msPerStep: 1000 });
    assert.deepEqual(await monitor.judge(id), [], 'nothing to compare with yet');
  }
  assert.deepEqual(baselines.get('films.test', 'seats'), { site: 'films.test', job: 'seats', steps: 4, tokens: 4000, ms: 4000, runs: 3 });

  const usual = await writeRun(store, { task: 'u4', job: 'seats', steps: 5 });
  assert.deepEqual(await monitor.judge(usual.task), []);

  const slow = await writeRun(store, { task: 'slow', job: 'seats', steps: 12 });
  const flags = await monitor.judge(slow.task);
  assert.equal(flags.length, 1);
  const [flag] = flags;
  assert.equal(flag!.kind, 'over_baseline');
  assert.equal(flag!.task, 'slow');
  assert.equal(flag!.site, 'films.test');
  assert.equal(flag!.severity, 'medium', '12 steps against a usual 4.25: 2.8 times');
  assert.equal(flag!.evidence[0], slow.spans[0]!.spanId, 'the agent\'s task span leads the evidence');
  assert.equal(baselines.get('films.test', 'seats')!.runs, 4, 'a flagged run does not move the baseline');

  assert.deepEqual(await monitor.judge(slow.task), flags, 'judging again returns the same flags');
  assert.equal(monitor.flags().length, 1);

  const other = await writeRun(store, { task: 'other-job', job: 'search', steps: 12 });
  assert.deepEqual(await monitor.judge(other.task), [], 'another job on the site has its own baseline');
});

test('judge: a failed task is an error flag with the failed spans as evidence, and teaches no baseline', async () => {
  const { store, monitor, baselines } = setup();
  const { task, spans } = await writeRun(store, { task: 'broke', steps: 3, status: 'error' });
  const [flag, ...rest] = await monitor.judge(task);
  assert.deepEqual(rest, []);
  assert.equal(flag!.kind, 'error');
  assert.equal(flag!.severity, 'high');
  assert.deepEqual(new Set(flag!.evidence), new Set(spans.filter((s) => s.status === 'error').map((s) => s.spanId)));
  assert.deepEqual(baselines.all(), []);
  assert.deepEqual(await monitor.judge('never-ran' as TaskId), []);
});

test('raise and onFlag: a raised flag is kept once and handed to listeners after raise returns', async () => {
  const { monitor } = setup();
  const seen: string[] = [];
  const off = monitor.onFlag((flag) => void seen.push(flag.id));
  const flag = newFlag({ task: 'task-x' as TaskId, kind: 'your_correction', severity: 'medium', evidence: ['span-1'] });
  monitor.raise(flag);
  monitor.raise(flag);
  assert.deepEqual(seen, []);
  await monitor.idle();
  assert.deepEqual(seen, [flag.id]);
  assert.deepEqual(monitor.flags(), [flag]);

  off();
  monitor.raise(newFlag({ task: 'task-y' as TaskId, kind: 'failed_check', severity: 'low', evidence: [] }));
  await monitor.idle();
  assert.equal(seen.length, 1);

  monitor.setStatus(flag.id, 'fixing');
  assert.equal(monitor.flags().find((f) => f.id === flag.id)?.status, 'fixing');
});

test('the monitor keeps its failures to itself: bad spans, a broken trace source, a throwing listener and a throwing session', async () => {
  const brokenTraces: TraceSource = {
    kind: 'catscan',
    getTrace: async () => Promise.reject(new Error('store is down')),
    getPayload: async () => null,
    search: async () => [],
    findings: async () => [],
  };
  const thrower = { status: () => 'working', send: () => { throw new Error('session is gone'); } } as unknown as Session;
  const { monitor } = setup({ traces: brokenTraces, sessions: () => thrower });
  monitor.onFlag(() => {
    throw new Error('listener blew up');
  });

  assert.doesNotThrow(() => {
    for (const junk of [null, 42, 'span', {}, { spanId: 1 }, []]) monitor.watch(junk);
  });
  assert.deepEqual(await monitor.judge('task-1' as TaskId), []);
  for (let i = 0; i < 3; i++) monitor.watch(step('task-loop', { session: 'sess-1' }));
  assert.doesNotThrow(() => monitor.warn('sess-1' as SessionId, 'note'));
  await monitor.idle();

  assert.equal(monitor.flags().length, 1, 'the loop is still flagged');
  const errors = monitor.errors().join('\n');
  assert.match(errors, /store is down/);
  assert.match(errors, /listener blew up/);
  assert.match(errors, /session is gone/);
});

test('flags survive a restart when the monitor is given a file', async () => {
  const file = join(tempDir(), 'flags.jsonl');
  const first = setup({ file }).monitor;
  const flag = newFlag({ task: 'task-x' as TaskId, site: 'films.test', kind: 'stall', severity: 'high', evidence: ['a', 'b'] });
  first.raise(flag);
  first.setStatus(flag.id, 'dismissed');

  const second = setup({ file }).monitor;
  assert.deepEqual(second.flags(), [{ ...flag, status: 'dismissed' }]);
});
