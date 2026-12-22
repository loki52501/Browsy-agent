// The monitor: a plain long-running process beside the agents, not an agent. It looks at each step
// span as it lands (loop, stall, error streak), compares a finished task with what its site and job
// usually take, keeps the flags, and can send a note to a running session. Everything it does runs
// from its own queue after the caller has returned, and its failures stay in `errors()`.
import { randomUUID } from 'node:crypto';
import { detect, remedyFor } from '../agent/detectors.ts';
import type { AnomalyType, Effect, Flag, FlagId, FlagKind, Monitor, Session, SessionId, StepRecord, TaskId, TraceSource } from '../contracts.ts';
import type { SpanRecord } from '../monitor/model.ts';
import { overBaseline, severityOf, MIN_RUNS, type Baselines } from './baseline.ts';
import { openLog, type LogPlace } from './jsonl.ts';
import { agentsOf, asRun, asSpan } from './traces.ts';

export interface WatchMonitor extends Monitor {
  /** A fixer taking a flag, fixing it, or the owner dismissing it. */
  setStatus(id: FlagId, status: Flag['status']): void;
  /** Calls `listener` with each new flag, after the code that raised it has returned. Returns an unsubscribe function. */
  onFlag(listener: (flag: Flag) => void): () => void;
  /** Resolves when everything queued so far has been looked at. */
  idle(): Promise<void>;
  /** What failed inside the monitor, newest last. Nothing here is ever thrown at a caller. */
  errors(): string[];
}

export type WatchDeps = {
  traces: TraceSource;
  baselines: Baselines;
  /** The session behind an id, for `warn`. Without it no note is sent. */
  sessions?: (id: SessionId) => Session | undefined;
  /** Flags are kept in this file (or Log) across restarts; in memory without one. */
  file?: LogPlace<Flag>;
  now?: () => number;
};

export function newFlag(flag: Omit<Flag, 'id' | 'status' | 'at'>, now: number = Date.now()): Flag {
  return { ...flag, id: `flag-${randomUUID()}` as FlagId, status: 'open', at: now };
}

/** The supervisor's anomalies the monitor flags while a task runs, and the flag each becomes. */
const LIVE_FLAGS: Partial<Record<AnomalyType, FlagKind>> = { loop: 'loop', stall: 'stall', error_streak: 'error' };

const EFFECTS: ReadonlySet<string> = new Set<Effect>(['new_tab', 'navigated', 'changed', 'scrolled', 'read', 'none']);
const text = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);

/**
 * A tool span as the supervisor's step record. The agent writes `effect`, `ok`, `label`, `sig`,
 * `mutating`, `fp` and `url` into the span's attrs; a span without `effect` is taken to have moved
 * the page when it worked, so missing data never reads as a loop.
 */
function stepOf(span: SpanRecord, i: number): StepRecord {
  const a = span.attrs;
  const ok = typeof a.ok === 'boolean' ? a.ok : span.status === 'ok';
  const effect = (typeof a.effect === 'string' && EFFECTS.has(a.effect) ? a.effect : ok ? 'changed' : 'none') as Effect;
  const still = effect === 'none' || effect === 'read';
  const errorClass = text(a.errorClass);
  const label = text(a.label);
  return {
    i,
    tool: span.name,
    sig: text(a.sig) ?? `${span.name}:${label ?? ''}`,
    ok,
    mutating: typeof a.mutating === 'boolean' ? a.mutating : effect !== 'read',
    effect,
    fpAfter: text(a.fp) ?? (still ? '' : span.spanId),
    urlAfter: text(a.url) ?? span.site ?? '',
    ...(errorClass ? { errorClass } : {}),
    ...(label ? { label } : {}),
  };
}

/** Steps kept per agent: the longest window a detector reads. */
const WINDOW = 16;
/** Live traces and judged tasks remembered; the oldest is dropped past this. */
const REMEMBERED = 500;
const ERRORS_KEPT = 50;
/** The slowest steps named as evidence of a run over its baseline. */
const SLOWEST = 3;

type LiveStep = { record: StepRecord; spanId: string };
type LiveTrace = { agents: Map<string, LiveStep[]>; raised: Set<string> };

const copy = (flag: Flag): Flag => ({ ...flag, evidence: [...flag.evidence] });

function remember<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.set(key, value);
  if (map.size > REMEMBERED) map.delete(map.keys().next().value as K);
}

export function createWatchMonitor(deps: WatchDeps): WatchMonitor {
  const now = deps.now ?? Date.now;
  const log = openLog<Flag>(deps.file);
  const flags = new Map<FlagId, Flag>();
  for (const flag of log.read()) flags.set(flag.id, flag);
  const listeners = new Set<(flag: Flag) => void>();
  const live = new Map<string, LiveTrace>();
  const judged = new Map<TaskId, FlagId[]>();
  const errors: string[] = [];

  const failed = (where: string, err: unknown): void => {
    errors.push(`${where}: ${err instanceof Error ? err.message : String(err)}`);
    if (errors.length > ERRORS_KEPT) errors.shift();
  };

  const queue: Array<() => void | Promise<void>> = [];
  let draining = false;
  const waiters: Array<() => void> = [];
  async function drain(): Promise<void> {
    for (let job = queue.shift(); job; job = queue.shift()) {
      try {
        await job();
      } catch (err) {
        failed('monitor', err);
      }
    }
    draining = false;
    for (const done of waiters.splice(0)) done();
  }
  function enqueue(job: () => void | Promise<void>): void {
    queue.push(job);
    if (draining) return;
    draining = true;
    setImmediate(() => void drain());
  }

  function store(flag: Flag): void {
    if (flags.has(flag.id)) return;
    flags.set(flag.id, copy(flag));
    log.append(flag);
    for (const listener of listeners) enqueue(() => listener(copy(flag)));
  }

  function warn(session: SessionId, note: string): void {
    try {
      const target = deps.sessions?.(session);
      // `send` starts a turn on an idle session, so a note goes only to one that is working.
      if (target?.status() === 'working') target.send(note);
    } catch (err) {
      failed('warn', err);
    }
  }

  function look(raw: unknown): void {
    const span = asSpan(raw);
    if (!span) return;
    if (span.kind === 'task') {
      if (span.parentSpanId === null) live.delete(span.traceId);
      else live.get(span.traceId)?.agents.delete(span.agent);
      return;
    }
    if (span.kind !== 'tool') return;
    let trace = live.get(span.traceId);
    if (!trace) remember(live, span.traceId, (trace = { agents: new Map(), raised: new Set() }));
    let steps = trace.agents.get(span.agent);
    if (!steps) trace.agents.set(span.agent, (steps = []));
    steps.push({ record: stepOf(span, (steps.at(-1)?.record.i ?? 0) + 1), spanId: span.spanId });
    if (steps.length > WINDOW) steps.shift();

    for (const anomaly of detect(steps.map((s) => s.record))) {
      const kind = LIVE_FLAGS[anomaly.type];
      if (!kind) continue;
      const once = `${span.agent}\u0000${kind}`;
      if (trace.raised.has(once)) continue;
      trace.raised.add(once);
      const count = typeof anomaly.evidence.count === 'number' ? anomaly.evidence.count : steps.length;
      store(
        newFlag(
          { task: span.traceId as TaskId, ...(span.site ? { site: span.site } : {}), kind, severity: anomaly.severity, evidence: steps.slice(-count).map((s) => s.spanId) },
          now(),
        ),
      );
      const session = text(span.attrs.session);
      if (session) warn(session as SessionId, `[Monitor] ${remedyFor(anomaly).message}`);
    }
  }

  async function judgeNow(task: TaskId): Promise<Flag[]> {
    const before = judged.get(task);
    if (before) return before.flatMap((id) => flags.get(id) ?? []).map(copy);
    const run = asRun(await deps.traces.getTrace(task));
    if (!run) return [];
    const found: Flag[] = [];
    const agents = agentsOf(run);
    const flaggedLive = [...flags.values()].some((flag) => flag.task === task);

    const broken = agents.filter((a) => a.task.status === 'error' || a.task.status === 'timeout');
    if (broken.length > 0) {
      const site = broken.find((a) => a.site)?.site;
      const evidence = [...new Set(broken.flatMap((a) => [a.task.spanId, ...a.failed.map((s) => s.spanId)]))];
      found.push(newFlag({ task, ...(site ? { site } : {}), kind: 'error', severity: 'high', evidence }, now()));
    }
    for (const agent of agents) {
      if (agent.task.status !== 'ok' || !agent.site || agent.steps.length === 0) continue;
      const measured = { steps: agent.steps.length, tokens: agent.tokens, ms: agent.ms };
      const baseline = deps.baselines.get(agent.site, agent.job);
      const over = baseline && baseline.runs >= MIN_RUNS ? overBaseline(measured, baseline) : [];
      if (over.length === 0) {
        // Only a run that went well, unflagged and within the usual, moves the baseline.
        if (!flaggedLive) deps.baselines.learn(agent.site, agent.job, measured);
        continue;
      }
      const slowest = [...agent.steps].sort((a, b) => b.durationMs - a.durationMs).slice(0, SLOWEST);
      found.push(newFlag({ task, site: agent.site, kind: 'over_baseline', severity: severityOf(over), evidence: [agent.task.spanId, ...slowest.map((s) => s.spanId)] }, now()));
    }
    remember(judged, task, found.map((f) => f.id));
    for (const flag of found) store(flag);
    return found;
  }

  return {
    watch: (span) => enqueue(() => look(span)),
    judge: (task) =>
      new Promise((resolve) =>
        enqueue(async () => {
          try {
            resolve(await judgeNow(task));
          } catch (err) {
            failed('judge', err);
            resolve([]);
          }
        }),
      ),
    raise(flag) {
      try {
        store(flag);
      } catch (err) {
        failed('raise', err);
      }
    },
    warn,
    flags: () => [...flags.values()].map(copy),
    setStatus(id, status) {
      const flag = flags.get(id);
      if (!flag || flag.status === status) return;
      flag.status = status;
      log.append(flag);
    },
    onFlag(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    idle: () => (draining ? new Promise((resolve) => waiters.push(resolve)) : Promise.resolve()),
    errors: () => [...errors],
  };
}
