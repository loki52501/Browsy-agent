import type {
  BrowserProvider,
  EventStore,
  Inbox,
  ModelRouter,
  RunTaskDeps,
  TaskControl,
  TaskId,
  TaskOutcome,
} from './contracts.ts';
import { TERMINAL } from './contracts.ts';
import { traceTaskDeps } from './monitor/taps/task.ts';
import { NOOP_TELEMETRY, type Telemetry } from './monitor/Telemetry.ts';

export type PushInbox = Inbox & { push(text: string): void };

export function createInbox(): PushInbox {
  const queue: string[] = [];
  let waiter: ((text: string) => void) | undefined;
  return {
    push(text) {
      if (waiter) {
        const resolve = waiter;
        waiter = undefined;
        resolve(text);
      } else {
        queue.push(text);
      }
    },
    drain() {
      return queue.splice(0);
    },
    next(signal) {
      const queued = queue.shift();
      if (queued !== undefined) return Promise.resolve(queued);
      return new Promise<string>((resolve, reject) => {
        if (signal.aborted) return reject(signal.reason);
        const onAbort = () => {
          waiter = undefined;
          reject(signal.reason);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        waiter = (text) => {
          signal.removeEventListener('abort', onAbort);
          resolve(text);
        };
      });
    },
  };
}

export type Runner = TaskControl & {
  /** Fail tasks a previous process left unfinished. Call once, after the store has replayed. */
  recover(): void;
  /** Resolves when nothing is running or queued. */
  idle(): Promise<void>;
};

export function createRunner(deps: {
  store: EventStore;
  router: Pick<ModelRouter, 'complete' | 'endpoints'>;
  browser: BrowserProvider;
  runTask: (deps: RunTaskDeps) => Promise<TaskOutcome>;
  maxSteps: number;
  maxConcurrent?: number;
  telemetry?: Telemetry;
}): Runner {
  const { store } = deps;
  const telemetry = deps.telemetry ?? NOOP_TELEMETRY;
  const maxConcurrent = deps.maxConcurrent ?? 3;
  const live = new Map<TaskId, { abort: AbortController; inbox: PushInbox; done: Promise<void> }>();
  const waiting: TaskId[] = [];
  const mail = new Map<TaskId, PushInbox>();

  const inboxFor = (taskId: TaskId): PushInbox => {
    let inbox = mail.get(taskId);
    if (!inbox) mail.set(taskId, (inbox = createInbox()));
    return inbox;
  };

  const outcomeOf = async (taskId: TaskId, abort: AbortController, inbox: PushInbox): Promise<TaskOutcome> => {
    store.append({ type: 'task.started', taskId });
    const task = store.state().tasks.get(taskId);
    if (!task) return { kind: 'failed', error: 'task vanished' };
    try {
      const taskDeps: RunTaskDeps = {
        task,
        complete: (req) => deps.router.complete(task.model, req),
        browser: deps.browser,
        emit: (body) => void store.append(body),
        inbox,
        signal: abort.signal,
        maxSteps: deps.maxSteps,
        contextTokens: deps.router.endpoints().find((endpoint) => endpoint.name === task.model.endpoint)?.contextTokens ?? 32_000,
      };
      return await deps.runTask(traceTaskDeps(taskDeps, telemetry));
    } catch (error) {
      if (abort.signal.aborted) return { kind: 'stopped' };
      return { kind: 'failed', error: error instanceof Error ? error.message : String(error) };
    }
  };

  const launch = (taskId: TaskId): void => {
    const abort = new AbortController();
    const inbox = inboxFor(taskId);
    // Each task is its own trace, whatever started it: a message, or the task before it in the queue.
    const done = telemetry.inTrace(taskId, () =>
      outcomeOf(taskId, abort, inbox).then((outcome) => {
        live.delete(taskId);
        mail.delete(taskId);
        if (outcome.kind === 'done') store.append({ type: 'task.done', taskId, answer: outcome.answer });
        else if (outcome.kind === 'failed') store.append({ type: 'task.failed', taskId, error: outcome.error });
        else store.append({ type: 'task.stopped', taskId });
        const next = waiting.shift();
        if (next) launch(next);
      }),
    );
    live.set(taskId, { abort, inbox, done });
  };

  const isOpen = (taskId: TaskId): boolean => {
    const task = store.state().tasks.get(taskId);
    return task !== undefined && !TERMINAL.includes(task.status);
  };

  return {
    start(taskId) {
      if (!isOpen(taskId) || live.has(taskId) || waiting.includes(taskId)) return;
      if (live.size < maxConcurrent) launch(taskId);
      else waiting.push(taskId);
    },
    deliver(taskId, text) {
      if (isOpen(taskId)) inboxFor(taskId).push(text);
    },
    stop(taskId) {
      const running = live.get(taskId);
      if (running) {
        running.abort.abort(new Error('stopped'));
        return;
      }
      const queued = waiting.indexOf(taskId);
      if (queued >= 0) waiting.splice(queued, 1);
      mail.delete(taskId);
      if (isOpen(taskId)) store.append({ type: 'task.stopped', taskId });
    },
    recover() {
      for (const task of store.state().tasks.values()) {
        if (!TERMINAL.includes(task.status) && !live.has(task.id) && !waiting.includes(task.id)) {
          store.append({ type: 'task.failed', taskId: task.id, error: 'The service restarted while this task was running.' });
        }
      }
    },
    async idle() {
      while (live.size > 0) await Promise.all([...live.values()].map((entry) => entry.done));
    },
  };
}
