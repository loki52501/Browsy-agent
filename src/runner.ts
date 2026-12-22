// Runs each task as one agent session and keeps the event log in step with it: started, each tool
// step, each question for the person, and how it ended. The agent is an orchestrator that grows its
// own team, so one task is one session tree, and this file only ever talks to its root.
import type { BrowsyAgent } from './agent/agent.ts';
import type { BrowsySession } from './agent/session.ts';
import type { TeamHost } from './agent/team.ts';
import type { AgentComputer, BrowserProvider, EventStore, Item, PendingAction, Session, SessionEvent, SessionId, SessionResult, Task, TaskControl, TaskId, ToolResult } from './contracts.ts';
import { TERMINAL } from './contracts.ts';
import { NOOP_TELEMETRY, type Telemetry } from './monitor/Telemetry.ts';
import { answerLike, noLike, yesLike } from './replies.ts';

export type Runner = TaskControl & {
  /** Fail tasks a previous process left unfinished. Call once, after the store has replayed. */
  recover(): void;
  /** Resolves when nothing is running or queued. */
  idle(): Promise<void>;
  /** A session of a running task, anywhere in its tree. */
  session(id: SessionId): Session | undefined;
};

type Running = {
  abort: AbortController;
  session?: BrowsySession;
  /**
   * Whether the task holds a place among the tasks that run at once. An orchestrator that asks the person
   * before any agent of its team has started gives its place up until the answer comes.
   */
  placed: boolean;
  /** The waiting action the person was last asked about. One question is shown at a time. */
  asked?: PendingAction;
  done: Promise<void>;
};
type Ended = Exclude<SessionResult, { kind: 'needs_you' }>;

/** What a message to a task with a question showing does: the four ways it can go, and asking again. */
type Reading = 'approve' | 'reject' | 'answer' | 'steer' | 'ask_again';

/**
 * How a message reads against the question showing. Only a direct reply (to the question's message, or
 * in the task's thread) can let a stop through; anything that is clearly not an answer steers the task
 * and leaves the question open. When unsure, the question stays open.
 */
function reading(asked: PendingAction, text: string, direct: boolean, onlyOpen: boolean, onlyQuestion: boolean): Reading {
  if (asked.reason === 'question') return direct || (onlyOpen && answerLike(text)) ? 'answer' : 'steer';
  // With one question open in the chat (one open task, one waiting action), a plain yes can only mean it.
  if (!direct) return yesLike(text) ? (onlyOpen && onlyQuestion ? 'approve' : 'ask_again') : 'steer';
  return yesLike(text) ? 'approve' : noLike(text) ? 'reject' : 'steer';
}

/** How much of a tool's answer one step of the event log keeps. The whole answer is in the trace. */
const OUTPUT_CHARS = 2000;

const textOf = (result: ToolResult): string =>
  (result.kind === 'ok' ? result.output : result.kind === 'error' ? `${result.errorClass}: ${result.message}` : result.kind === 'later' ? `started ${result.handle}` : result.question).slice(0, OUTPUT_CHARS);

function findSession(root: Session, id: SessionId): Session | undefined {
  if (root.id === id) return root;
  for (const child of 'children' in root ? (root as Session & TeamHost).children() : []) {
    const found = findSession(child, id);
    if (found) return found;
  }
  return undefined;
}

/** The waiting tools that hand the page to the person, who then gets a live link to the browser. */
const HANDS_OVER = new Set(['hand_over', 'captcha', 'pay']);
const handOverText = (task: Task, link: string): string =>
  `${task.title}\nHere is a live link to the browser, so you can do it yourself: ${link}\nIt gives full control of that browser and works for about 15 minutes. Do not share it. When you are done, reply to my question.`;

export function createRunner(deps: {
  store: EventStore;
  browser: BrowserProvider;
  /** The agent that takes a request. Its session is the task; the agents it starts are its own business. */
  agent: (task: Task) => BrowsyAgent | Promise<BrowsyAgent>;
  maxConcurrent?: number;
  telemetry?: Telemetry;
  /** Told every item of every session of a task, as it happens. */
  onItem?: (task: Task, session: SessionId, item: Item) => void;
  /**
   * Sends the person a message in their own chat that is never recorded: a hand-over's live link to the
   * agent's browser (it gives control of the browser), or a payment's approval link.
   */
  tellPrivately?: (task: Task, text: string) => Promise<void>;
  /** The task's use of its owner's computer, closed when the task ends. */
  computer?: (task: Task) => { access: AgentComputer; close(): Promise<void> };
}): Runner {
  const { store } = deps;
  const telemetry = deps.telemetry ?? NOOP_TELEMETRY;
  const maxConcurrent = deps.maxConcurrent ?? 3;
  const live = new Map<TaskId, Running>();
  /** Tasks waiting for a place, first come first: new ones, and answered ones going on (in `resume`). */
  const waiting: TaskId[] = [];
  const resume = new Map<TaskId, () => void>();
  /** Messages for a task whose session has not started yet. */
  const mail = new Map<TaskId, string[]>();

  /** The task's browsers, with each one that opens written to the event log. */
  const browserFor = (taskId: TaskId): BrowserProvider => ({
    name: deps.browser.name,
    async open(signal, opts) {
      const opened = await deps.browser.open(signal, opts);
      store.append({ type: 'browser.opened', taskId, provider: deps.browser.name, ...(opened.liveViewUrl ? { liveViewUrl: opened.liveViewUrl } : {}) });
      return opened;
    },
  });

  const placesTaken = (): number => [...live.values()].filter((running) => running.placed).length;
  /** The running tasks that hold a place and wait on the person. */
  const waitingOnPerson = (except: TaskId): TaskId[] =>
    [...live].flatMap(([id, running]) => (id !== except && running.placed && (running.session?.waiting().length ?? 0) > 0 ? [id] : []));
  /** Gives each free place to the task that has waited longest. */
  const fill = (): void => {
    for (let next = waiting[0]; next !== undefined && placesTaken() < maxConcurrent; next = waiting[0]) {
      waiting.shift();
      const goOn = resume.get(next);
      resume.delete(next);
      if (goOn) goOn();
      else launch(next);
    }
  };

  /** Shows the person the next waiting action, in the order they were asked, unless the one they were shown is still waiting. */
  const ask = (taskId: TaskId, running: Running): void => {
    const pending = [...(running.session?.waiting() ?? [])].sort((a, b) => a.askedAt - b.askedAt);
    if (running.asked && pending.some((action) => action.id === running.asked?.id)) return;
    running.asked = pending[0];
    if (running.asked) store.append({ type: 'task.asked', taskId, question: running.asked.question });
  };

  const follow = async (task: Task, running: Running, session: BrowsySession): Promise<void> => {
    const paths = new Map<SessionId, string>([[session.id, session.path]]);
    const calls = new Map<string, Extract<Item, { kind: 'tool_call' }>>();
    let steps = 0;
    const record = (event: SessionEvent): void => {
      if (event.type === 'child') paths.set(event.child, event.path);
      else if (event.type === 'browser_gone') store.append({ type: 'browser.gone', taskId: task.id });
      else if (event.type === 'waiting' || event.type === 'status' || event.type === 'ended') ask(task.id, running);
      // The orchestrator asks before its team has started: it holds no browser, so its place goes to a queued task.
      if (event.type === 'waiting' && event.session === session.id && session.level === 'orchestrator' && session.children().length === 0 && running.placed) {
        running.placed = false;
        fill();
      }
      // hand_over, or the captcha tool when the check could not be solved: the person gets a live link to the browser.
      if (event.type === 'waiting' && HANDS_OVER.has(event.action.tool) && deps.tellPrivately) {
        const waiting = findSession(session, event.session) as BrowsySession | undefined;
        void waiting
          ?.liveLink()
          .then((link) => (link ? deps.tellPrivately!(task, handOverText(task, link)) : undefined))
          .catch((error: unknown) => console.error(`Could not send the live link for task ${task.id}:`, error instanceof Error ? error.message : String(error)));
      }
      if (event.type !== 'item') return;
      const { item } = event;
      deps.onItem?.(task, event.session, item);
      if (item.kind === 'tool_call') calls.set(`${event.session}:${item.id}`, item);
      if (item.kind !== 'tool_result') return;
      const call = calls.get(`${event.session}:${item.callId}`);
      if (!call) return;
      calls.delete(`${event.session}:${item.callId}`);
      store.append({ type: 'step.tool', taskId: task.id, step: ++steps, agent: paths.get(event.session) ?? '', tool: call.name, args: call.args, ok: item.result.kind !== 'error', output: textOf(item.result) });
    };
    for await (const event of session.events()) {
      try {
        record(event);
      } catch (error) {
        console.error(`Could not record a ${event.type} event of task ${task.id}:`, error);
      }
    }
  };

  const run = async (taskId: TaskId, running: Running): Promise<Ended> => {
    store.append({ type: 'task.started', taskId });
    const task = store.state().tasks.get(taskId);
    if (!task) return { kind: 'failed', error: 'task vanished' };
    const computer = deps.computer?.(task);
    try {
      const tellPerson = deps.tellPrivately ? (text: string) => deps.tellPrivately!(task, text) : undefined;
      const session = (await deps.agent(task)).start(task.request, { browser: browserFor(taskId), signal: running.abort.signal, slug: task.title || task.request.slice(0, 40), ...(computer ? { computer: computer.access } : {}), ...(tellPerson ? { tellPerson } : {}), chatId: task.channel.chatId });
      running.session = session;
      for (const text of mail.get(taskId) ?? []) session.send(text);
      mail.delete(taskId);
      await follow(task, running, session);
      const result = await session.result();
      return result.kind === 'needs_you' ? { kind: 'failed', error: 'The session ended while it waited for the person.' } : result;
    } catch (error) {
      if (running.abort.signal.aborted) return { kind: 'stopped', by: 'you' };
      return { kind: 'failed', error: error instanceof Error ? error.message : String(error) };
    } finally {
      // The request's folders on the computer go now; the machine pauses when the owner has no other request open.
      await computer?.close().catch((error: unknown) => console.error(`Could not close the computer of task ${taskId}:`, error));
    }
  };

  const launch = (taskId: TaskId): void => {
    const running: Running = { abort: new AbortController(), placed: true, done: Promise.resolve() };
    live.set(taskId, running);
    // Each task is its own trace, whatever started it: a message, or the task before it in the queue.
    running.done = telemetry.inTrace(taskId, () =>
      run(taskId, running).then((result) => {
        live.delete(taskId);
        mail.delete(taskId);
        resume.delete(taskId);
        if (waiting.includes(taskId)) waiting.splice(waiting.indexOf(taskId), 1);
        if (result.kind === 'done') store.append({ type: 'task.done', taskId, answer: result.answer });
        else if (result.kind === 'failed') store.append({ type: 'task.failed', taskId, error: result.error });
        else if (result.by === 'stuck') store.append({ type: 'task.failed', taskId, error: 'I kept repeating steps that changed nothing, so I stopped.' });
        else store.append({ type: 'task.stopped', taskId });
        fill();
      }),
    );
  };

  const isOpen = (taskId: TaskId): boolean => {
    const task = store.state().tasks.get(taskId);
    return task !== undefined && !TERMINAL.includes(task.status);
  };

  return {
    start(taskId) {
      if (!isOpen(taskId) || live.has(taskId) || waiting.includes(taskId)) return;
      if (placesTaken() < maxConcurrent) return launch(taskId);
      waiting.push(taskId);
      const on = waitingOnPerson(taskId);
      if (on.length > 0) store.append({ type: 'task.queued', taskId, waitingOn: on });
    },
    deliver(taskId, text, opts = {}) {
      if (!isOpen(taskId)) return;
      const running = live.get(taskId);
      const session = running?.session;
      if (!running || !session) {
        mail.set(taskId, [...(mail.get(taskId) ?? []), text]);
        return;
      }
      const asked = session.waiting().find((action) => action.id === running.asked?.id);
      // With nothing asked, the message steers the task: the orchestrator reads it at its next step.
      if (!asked) return session.send(text);
      const task = store.state().tasks.get(taskId);
      const onlyOpen = [...store.state().tasks.values()].filter((t) => t.channel.chatId === task?.channel.chatId && !TERMINAL.includes(t.status)).length === 1;
      const said = reading(asked, text.trim(), opts.direct === true, onlyOpen, session.waiting().length === 1);
      if (said === 'ask_again') {
        store.append({ type: 'task.asked', taskId, question: asked.question, replyToApprove: true });
        return;
      }
      if (said === 'steer') {
        session.steer(text);
        store.append({ type: 'task.steered', taskId });
        return;
      }
      const decide = (): void => {
        if (said === 'approve') session.approve(asked.id);
        else if (said === 'reject') session.reject(asked.id, text.trim());
        else session.answer(asked.id, text);
        ask(taskId, running);
      };
      if (running.placed) return decide();
      // An answered task takes a place again before it goes on, and waits in the queue when none is free.
      if (placesTaken() < maxConcurrent) {
        running.placed = true;
        return decide();
      }
      resume.set(taskId, () => {
        running.placed = true;
        decide();
      });
      if (!waiting.includes(taskId)) waiting.push(taskId);
      store.append({ type: 'task.queued', taskId, waitingOn: waitingOnPerson(taskId) });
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
          // Marked stopped, never run again by itself; the gateway tells the person once, naming it.
          store.append({ type: 'task.stopped', taskId: task.id, restarted: true });
        }
      }
    },
    async idle() {
      while (live.size > 0) await Promise.all([...live.values()].map((entry) => entry.done));
    },
    session(id) {
      for (const { session } of live.values()) {
        const found = session && findSession(session, id);
        if (found) return found;
      }
      return undefined;
    },
  };
}
