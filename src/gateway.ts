// Turns chat messages into task events and task events into chat messages.
import { randomUUID } from 'node:crypto';
import { ROLES, TERMINAL } from './contracts.ts';
import { userCommand, type Roster } from './settings/users.ts';
import type {
  Channel,
  ChannelRef,
  Event,
  EventStore,
  Inbound,
  Judge,
  ModelRouter,
  Resolution,
  State,
  Task,
  TaskControl,
  TaskId,
  TaskStatus,
} from './contracts.ts';
import { direct, openTasks, resolve } from './resolver.ts';
import { isOpen, modelChange } from './state.ts';

export type Gateway = {
  handle(inbound: Inbound): Promise<void>;
  run(signal: AbortSignal): Promise<void>;
  dispose(): void;
};

const HELP = [
  'Send me a task in plain words and I will do it in a browser.',
  'Reply to any message about a task to add to it or answer it.',
  '/tasks  list open tasks',
  '/stop  stop a task (reply to one of its messages, or /stop <number>)',
  '/models  show the models in use',
  '/model <role> <model>  change a role\'s model; <endpoint>:<model> changes both (the owner)',
  '/users, /user add <chat id> [name], /user remove <chat id>  who Browsy serves (the owner)',
  '/dream undo <trace>  undo what one dream pass changed in memory (the owner)',
].join('\n');

const STATUS_WORDS: Record<TaskStatus, string> = {
  queued: 'queued',
  running: 'running',
  waiting_user: 'waiting for you',
  done: 'done',
  failed: 'failed',
  stopped: 'stopped',
};

/** The text sent to the person for an event, or undefined when the event says nothing to them. */
function outboundText(event: Event, task: Task, state: State): string | undefined {
  switch (event.type) {
    // A message becomes a task, said to the person, only when its first browser opens; until then it is a chat
    // and its answer is the one reply.
    case 'browser.opened':
      return 'New task: I am opening a browser for this. Reply to this message to add to it, or send /stop to stop it.';
    case 'task.asked':
      if (event.replyToApprove) {
        const how = task.channel.threadId === undefined ? 'reply to this message with yes' : 'answer yes in this thread';
        return `That yes was not a reply to my question, so I did not take it as one. To approve, ${how}.\n${event.question}`;
      }
      return task.channel.threadId === undefined ? `${event.question}\n(Reply to this message to answer.)` : event.question;
    case 'task.steered':
      return 'Passed on to the task. My question is still open; reply to it to answer.';
    case 'task.queued': {
      const names = candidatesOf(state, event.waitingOn).map(nameOf);
      if (names.length === 0) return 'Queued: it goes on when a running task finishes.';
      return `Queued: ${names.join(', ')} ${names.length === 1 ? 'is' : 'are'} waiting for your answer, so this starts when one of them finishes or a place frees.`;
    }
    case 'browser.gone':
      return 'The browser closed while it waited for your answer. That step will be redone after you answer.';
    case 'task.update':
      return event.text;
    case 'task.done':
      return event.answer;
    case 'task.failed':
      return `Could not finish: ${event.error}`;
    case 'task.stopped':
      return event.restarted
        ? `Stopped: Browsy restarted while "${nameOf(task)}" was running. It will not run again by itself; send the request again to run it.`
        : 'Stopped.';
    case 'anomaly':
      return event.anomaly.severity === 'high' && event.remedy.kind === 'ask_user' ? event.remedy.message : undefined;
    default:
      return undefined;
  }
}

/** The task a person means by its number in a list or by naming its title. */
function findTask(text: string, tasks: Task[]): Task | undefined {
  const said = text.trim().toLowerCase().replace(/[.)]$/, '');
  if (/^\d+$/.test(said)) return tasks[Number(said) - 1];
  return tasks
    .filter((task) => task.title !== '' && said.includes(task.title.toLowerCase()))
    .sort((a, b) => b.title.length - a.title.length)[0];
}

/** How a task is named to the person: its title, or the start of its request in quotes when it has none. */
const nameOf = (task: Task): string => task.title || `"${quote(task.request)}"`;

function numbered(tasks: Task[]): string[] {
  return tasks.map((task, i) => `${i + 1}. ${nameOf(task)}`);
}

function quote(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > 60 ? `${flat.slice(0, 59)}…` : flat;
}

/** What a message says: its words, and where a file it brought was saved, so an agent can read or upload it. */
function textOf(inbound: Inbound): string {
  const words = inbound.text.trim();
  const { file } = inbound;
  if (!file) return words;
  const note = `Attached file: ${file.name} (${file.mime}, ${file.bytes} bytes), saved as ${file.path}`;
  return words ? `${words}\n${note}` : note;
}

function titleFrom(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 64);
}

export function createGateway(deps: {
  store: EventStore;
  channel: Channel;
  control: TaskControl;
  judge?: Judge;
  router: Pick<ModelRouter, 'endpoints'>;
  newId?: () => TaskId;
  /** A message that answers a change waiting for the owner's yes (Settings): what to reply, or undefined when it is not one. */
  confirm?: (inbound: Inbound) => string | undefined;
  /** What the person is called, for a small-talk reply. */
  personName?: (chatId: number) => Promise<string | undefined>;
  /** Who is served and who owns Browsy. Given: /model is the owner's alone, and the owner has /user and /users. */
  roster?: Roster;
  /** The owner's /dream undo <trace>: undoes a whole dream pass and says what it did. */
  undoDream?: (trace: string) => Promise<string>;
}): Gateway {
  const { store, channel, control, judge, router } = deps;
  const newId = deps.newId ?? (() => randomUUID() as TaskId);
  /** Chats where the "which task" pick was already asked a second time. */
  const reasked = new Set<number>();
  /** The person's message that a new task's acknowledgment replies to. */
  const ackReplyTo = new Map<TaskId, number>();
  /** Tasks whose first browser has been announced. */
  const announced = new Set<TaskId>();
  /** Sends run one after another so the person reads them in event order. */
  let outbox = Promise.resolve();

  const unsubscribe = store.subscribe((event) => {
    if (!('taskId' in event)) return;
    const task = store.state().tasks.get(event.taskId);
    if (!task) return;
    if (event.type === 'browser.opened' && announced.has(task.id)) return;
    if (event.type === 'browser.opened') announced.add(task.id);
    const body = outboundText(event, task, store.state());
    if (body === undefined) return;
    const to = task.channel;
    // The title starts a message only where it tells open tasks apart: two or more open in a chat with no thread per task.
    const open = [...store.state().tasks.values()].filter((t) => t.channel.chatId === task.channel.chatId && !TERMINAL.includes(t.status)).length;
    const text = task.title && to.threadId === undefined && open >= 2 ? `${task.title}\n${body}` : body;
    // The task's first message to the person replies to the message that asked for it.
    const replyTo = ackReplyTo.get(task.id);
    ackReplyTo.delete(task.id);
    outbox = outbox.then(async () => {
      try {
        const { messageId } = await channel.send(to, text, replyTo === undefined ? undefined : { replyTo });
        store.append({ type: 'channel.sent', taskId: task.id, channel: to, messageId });
      } catch (err) {
        console.error(`Could not send the ${event.type} message for task ${task.id}:`, err);
      }
    });
  });

  async function reply(inbound: Inbound, text: string): Promise<void> {
    await channel.send(inbound.channel, text, { replyTo: inbound.messageId });
  }

  async function handle(inbound: Inbound): Promise<void> {
    const text = textOf(inbound);
    if (!text) return;
    if (text.startsWith('/')) return command(inbound, text);
    const confirmed = deps.confirm?.(inbound);
    if (confirmed !== undefined) return reply(inbound, confirmed);
    const state = store.state();
    const pending = state.clarify.get(inbound.channel.chatId);
    const hit = direct(inbound, state);
    if (pending && hit === undefined) return pick(inbound, pending);
    const to = await resolve({ ...inbound, text }, state, judge);
    return route(inbound, text, to, to.kind === 'existing' && to.taskId === hit);
  }

  /** `isDirect`: the message replies to the task's message or is in its thread, so it may answer the task's question. */
  async function route(inbound: Inbound, text: string, to: Resolution, isDirect = false): Promise<void> {
    if (to.kind === 'ask') return askWhich(inbound, text, to.candidates);
    if (to.kind === 'new') {
      // Small talk is answered in chat, as a chatbot would: no task, no agents.
      const chat = await converse(inbound, text);
      if (chat) return reply(inbound, chat);
      for (const request of await splitTasks(text)) await createTask(inbound, request);
      return;
    }
    const task = store.state().tasks.get(to.taskId);
    if (task && isOpen(task)) {
      store.append({ type: 'task.message', taskId: task.id, text });
      control.deliver(task.id, text, { direct: isDirect });
      return;
    }
    // A reply to a task that has ended is a follow-up: a new task that carries the ended one's request and answer.
    await createTask(inbound, text, task?.id);
  }

  async function createTask(inbound: Inbound, request: string, follows?: TaskId): Promise<void> {
    const title = await nameTask(request);
    const taskId = newId();
    const { kind, chatId } = inbound.channel;
    const chat: ChannelRef = { kind, chatId };
    ackReplyTo.set(taskId, inbound.messageId);
    store.append({ type: 'task.created', taskId, title, request, channel: chat, model: { ...store.state().models.lead }, ...(follows ? { follows } : {}) });
    const threadId = await channel.openThread(chatId, title || 'Browsy task').catch((err: unknown) => {
      console.error(`Could not open a thread for task ${taskId}:`, err);
      return undefined;
    });
    if (threadId !== undefined) store.append({ type: 'task.thread', taskId, threadId });
    control.start(taskId);
  }

  async function splitTasks(text: string): Promise<string[]> {
    if (!judge) return [text];
    try {
      const parts = await judge.splitTasks(text);
      return parts.length > 0 ? parts : [text];
    } catch (err) {
      console.error('The judge could not split a message; treating it as one task:', err);
      return [text];
    }
  }

  async function converse(inbound: Inbound, text: string): Promise<string | undefined> {
    // Only a short message can be small talk; anything longer is a request.
    if (!judge?.converse || text.length > 200 || inbound.file) return undefined;
    try {
      return await judge.converse(text, deps.personName ? { name: await deps.personName(inbound.channel.chatId) } : {});
    } catch (err) {
      console.error('The judge could not tell small talk from a request:', err instanceof Error ? err.message : err);
      return undefined;
    }
  }

  async function nameTask(request: string): Promise<string> {
    // No title rather than the request's first words; the judge logs why it could not name one.
    if (!judge) return '';
    try {
      return titleFrom(await judge.nameTask(request));
    } catch (err) {
      console.error('The judge could not name a task:', err instanceof Error ? err.message : err);
      return '';
    }
  }

  function question(text: string, candidates: TaskId[]): string {
    const tasks = candidatesOf(store.state(), candidates);
    return [
      `Which task is this for? "${quote(text)}"`,
      ...numbered(tasks),
      `${tasks.length + 1}. a new task`,
      'Answer with a number.',
    ].join('\n');
  }

  async function askWhich(inbound: Inbound, text: string, candidates: TaskId[]): Promise<void> {
    const { chatId } = inbound.channel;
    store.append({ type: 'clarify.asked', chatId, text, candidates });
    reasked.delete(chatId);
    await reply(inbound, question(text, candidates));
  }

  async function pick(inbound: Inbound, pending: { text: string; candidates: TaskId[] }): Promise<void> {
    const { chatId } = inbound.channel;
    const tasks = candidatesOf(store.state(), pending.candidates);
    const said = inbound.text.trim().toLowerCase();
    const chosen = findTask(said, tasks);
    const isNew = !chosen && (said.replace(/[.)]$/, '') === String(tasks.length + 1) || said.includes('new task'));
    if (!chosen && !isNew) {
      if (!reasked.has(chatId)) {
        reasked.add(chatId);
        return reply(inbound, `I did not catch that.\n${question(pending.text, pending.candidates)}`);
      }
      reasked.delete(chatId);
      store.append({ type: 'clarify.resolved', chatId });
      return reply(
        inbound,
        `I still could not tell which task that was for, so I set it aside: "${quote(pending.text)}". Reply to a task's message to send it there.`,
      );
    }
    reasked.delete(chatId);
    store.append({ type: 'clarify.resolved', chatId });
    return route(inbound, pending.text, chosen ? { kind: 'existing', taskId: chosen.id } : { kind: 'new' });
  }

  // ---------- commands ----------

  type Command = (inbound: Inbound, args: string[]) => Promise<void>;

  const showHelp: Command = (inbound) => reply(inbound, HELP);

  const listTasks: Command = (inbound) => {
    const open = openTasks(store.state(), inbound.channel.chatId);
    if (open.length === 0) return reply(inbound, 'No open tasks.');
    const lines = open.map((task, i) => `${i + 1}. ${nameOf(task)} (${STATUS_WORDS[task.status]}, ${task.steps} steps)`);
    return reply(inbound, ['Open tasks:', ...lines].join('\n'));
  };

  const stopTask: Command = async (inbound, args) => {
    const state = store.state();
    const open = openTasks(state, inbound.channel.chatId);
    const targetId =
      args.length > 0
        ? findTask(args.join(' '), open)?.id
        : direct(inbound, state) ?? (open.length === 1 ? open[0]?.id : undefined);
    const task = targetId === undefined ? undefined : state.tasks.get(targetId);
    if (!task) {
      if (open.length === 0) return reply(inbound, 'No open tasks to stop.');
      return reply(inbound, ['Which task should I stop? Send /stop with its number.', ...numbered(open)].join('\n'));
    }
    if (!isOpen(task)) return reply(inbound, `${task.title}\nThis task has already finished.`);
    store.append({ type: 'task.stop_requested', taskId: task.id, by: 'telegram' });
    control.stop(task.id);
  };

  const showModels: Command = (inbound) => {
    const { models } = store.state();
    const lines = ROLES.map((role) => `${role}: ${models[role].model} on ${models[role].endpoint}`);
    const endpoints = router.endpoints().map((e) => `${e.name} (${e.kind})`);
    return reply(inbound, [...lines, `Endpoints: ${endpoints.join(', ') || 'none'}`].join('\n'));
  };

  const setModel: Command = async (inbound, args) => {
    // The models serve everyone, so only the owner changes them.
    if (deps.roster && inbound.channel.chatId !== deps.roster.owner) return reply(inbound, 'Only the owner can change the models.');
    const [role, spec] = args;
    if (role === undefined || spec === undefined) {
      return reply(inbound, `Usage: /model <role> <model> or /model <role> <endpoint>:<model>. Roles: ${ROLES.join(', ')}.`);
    }
    const colon = spec.indexOf(':');
    const input = colon < 0 ? { role, model: spec } : { role, endpoint: spec.slice(0, colon), model: spec.slice(colon + 1) };
    const change = modelChange(store.state(), router.endpoints().map((e) => e.name), input);
    if (!change.ok) return reply(inbound, change.error);
    store.append({ type: 'settings.model', role: change.role, choice: change.choice });
    return reply(
      inbound,
      `${change.role} now uses ${change.choice.model} on ${change.choice.endpoint}. Tasks already running keep their model.`,
    );
  };

  const dream: Command = async (inbound, args) => {
    if (!deps.undoDream) return reply(inbound, 'The dream job is off (BROWSY_DREAM=on turns it on).');
    if (deps.roster?.owner === undefined || inbound.channel.chatId !== deps.roster.owner) return reply(inbound, 'Only the owner can undo a dream.');
    const [verb, trace] = args;
    if (verb !== 'undo' || !trace) return reply(inbound, 'Usage: /dream undo <trace id>');
    return reply(inbound, await deps.undoDream(trace));
  };

  const COMMANDS = new Map<string, Command>([
    ['start', showHelp],
    ['help', showHelp],
    ['tasks', listTasks],
    ['stop', stopTask],
    ['models', showModels],
    ['model', setModel],
    ['dream', dream],
  ]);

  async function command(inbound: Inbound, text: string): Promise<void> {
    const [head = '', ...args] = text.split(/\s+/);
    const name = (head.slice(1).split('@')[0] ?? '').toLowerCase();
    const run = COMMANDS.get(name);
    const owners = deps.roster ? userCommand(deps.roster, inbound.channel.chatId, text) : undefined;
    if (owners !== undefined) return reply(inbound, owners);
    if (!run) return reply(inbound, `Unknown command /${name}.\n${HELP}`);
    return run(inbound, args);
  }

  return {
    handle,
    run(signal) {
      return channel.run(async (inbound) => {
        try {
          await handle(inbound);
        } catch (err) {
          console.error(`Could not handle message ${inbound.messageId} in chat ${inbound.channel.chatId}:`, err);
        }
      }, signal);
    },
    dispose: unsubscribe,
  };
}

function candidatesOf(state: State, ids: TaskId[]): Task[] {
  return ids.map((id) => state.tasks.get(id)).filter((task) => task !== undefined);
}
