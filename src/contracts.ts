// Shared data shapes and module boundaries for Browsy slice 1.
// Types only: no logic lives here. Every module imports its shapes from this file.
import type { Telemetry } from './monitor/Telemetry.ts';

// ---------- identity ----------

export type TaskId = string & { readonly __brand: 'TaskId' };

/** Where a conversation lives. Phone (Vapi) joins this union in a later slice. */
export type ChannelRef = { kind: 'telegram'; chatId: number; threadId?: number };

// ---------- models ----------

/** `endpoint` names a configured endpoint; `model` is any model id that endpoint serves. */
export type ModelChoice = { endpoint: string; model: string };
export type EndpointKind = 'anthropic' | 'openai';
export type Role = 'lead' | 'judge';
export const ROLES: readonly Role[] = ['lead', 'judge'];

export type ToolSpec = { name: string; description: string; schema: Record<string, unknown> };
export type ToolCall = { id: string; name: string; args: Record<string, unknown> };

export type ChatMessage =
  | { role: 'user'; text: string }
  | { role: 'assistant'; text: string; calls: ToolCall[] }
  | { role: 'tool'; callId: string; text: string; isError?: boolean };

export type ModelRequest = {
  system: string;
  messages: ChatMessage[];
  tools: ToolSpec[];
  maxTokens?: number;
  signal?: AbortSignal;
};

export type ModelReply = {
  text: string;
  calls: ToolCall[];
  /** `cached` is the part of `input` the provider served from its cache, when it reports one. */
  usage: { input: number; output: number; cached?: number };
  stop: 'end' | 'tool' | 'length';
};

/** One provider address. The model is a per-request argument, so it changes without touching the endpoint. */
export interface ModelEndpoint {
  readonly name: string;
  readonly kind: EndpointKind;
  /** How many tokens one request to this endpoint may hold. The agent trims its conversation to fit. */
  readonly contextTokens: number;
  complete(model: string, req: ModelRequest): Promise<ModelReply>;
}

export type EndpointInfo = { name: string; kind: EndpointKind; contextTokens: number };

export interface ModelRouter {
  endpoints(): EndpointInfo[];
  /** Throws if `choice.endpoint` is not configured. */
  complete(choice: ModelChoice, req: ModelRequest): Promise<ModelReply>;
}

// ---------- browser ----------

export type PageElement = { ref: string; role: string; name: string; type?: string; value?: string };

export type Observation = {
  url: string;
  title: string;
  text: string;
  elements: PageElement[];
  /** Fingerprint of the visible page; equal fingerprints mean nothing changed. */
  fp: string;
  tabCount: number;
  scrollY: number;
};

export type Action =
  | { tool: 'navigate'; url: string }
  | { tool: 'click'; ref: string }
  | { tool: 'type'; ref: string; text: string; submit?: boolean }
  | { tool: 'scroll'; direction: 'up' | 'down' }
  | { tool: 'wait'; seconds: number }
  | { tool: 'run_js'; code: string }
  | { tool: 'snapshot' };

export type ActResult =
  | { ok: true; output?: string }
  | { ok: false; errorClass: string; message: string };

export interface BrowserSession {
  readonly liveViewUrl?: string;
  observe(): Promise<Observation>;
  act(action: Action): Promise<ActResult>;
  close(): Promise<void>;
}

export interface BrowserProvider {
  readonly name: string;
  /** `label` names the agent on its pointer in the page, so a watcher can tell whose browser it is. */
  open(signal?: AbortSignal, opts?: { label?: string }): Promise<BrowserSession>;
}

// ---------- supervisor ----------

export type Effect = 'new_tab' | 'navigated' | 'changed' | 'scrolled' | 'read' | 'none';

/** One agent step as the supervisor sees it. */
export type StepRecord = {
  i: number;
  tool: string;
  sig: string;
  ok: boolean;
  mutating: boolean;
  effect: Effect;
  fpAfter: string;
  urlAfter: string;
  errorClass?: string;
  label?: string;
};

export type AnomalyType = 'loop' | 'oscillation' | 'error_streak' | 'stall' | 'observe_loop' | 'budget' | 'blocked';
export type Anomaly = { type: AnomalyType; severity: 'low' | 'medium' | 'high'; evidence: Record<string, unknown> };
export type Remedy = { kind: 'course_correct' | 'ask_user' | 'wrap_up'; message: string };

// ---------- tasks ----------

export type TaskStatus = 'queued' | 'running' | 'waiting_user' | 'done' | 'failed' | 'stopped';
export const TERMINAL: readonly TaskStatus[] = ['done', 'failed', 'stopped'];

export type Task = {
  id: TaskId;
  /** Short name said back to the person; every reply about the task starts with it. */
  title: string;
  request: string;
  channel: ChannelRef;
  status: TaskStatus;
  /** Fixed when the task is created. A later model change applies to the next task. */
  model: ModelChoice;
  steps: number;
  pendingQuestion?: string;
  answer?: string;
  error?: string;
  liveViewUrl?: string;
  createdAt: number;
  updatedAt: number;
};

// ---------- events: the single source of truth ----------

export type EventBody =
  | { type: 'task.created'; taskId: TaskId; title: string; request: string; channel: ChannelRef; model: ModelChoice }
  | { type: 'task.thread'; taskId: TaskId; threadId: number }
  | { type: 'task.started'; taskId: TaskId }
  | { type: 'task.message'; taskId: TaskId; text: string }
  | { type: 'task.asked'; taskId: TaskId; question: string }
  | { type: 'task.stop_requested'; taskId: TaskId; by: 'telegram' | 'panel' }
  | { type: 'task.done'; taskId: TaskId; answer: string }
  | { type: 'task.failed'; taskId: TaskId; error: string }
  | { type: 'task.stopped'; taskId: TaskId }
  | { type: 'browser.opened'; taskId: TaskId; provider: string; liveViewUrl?: string }
  | {
      type: 'step.model';
      taskId: TaskId;
      step: number;
      model: ModelChoice;
      ms: number;
      usage: { input: number; output: number; cached?: number };
      text: string;
      calls: ToolCall[];
    }
  | { type: 'step.action'; taskId: TaskId; step: number; action: Action; result: ActResult; record: StepRecord }
  | { type: 'anomaly'; taskId: TaskId; step: number; anomaly: Anomaly; remedy: Remedy }
  | { type: 'channel.sent'; taskId: TaskId; channel: ChannelRef; messageId: number }
  | { type: 'clarify.asked'; chatId: number; text: string; candidates: TaskId[] }
  | { type: 'clarify.resolved'; chatId: number }
  | { type: 'settings.model'; role: Role; choice: ModelChoice };

export type Event = EventBody & { seq: number; ts: number };

/** Everything derived from the event log by a pure reducer. */
export type State = {
  tasks: Map<TaskId, Task>;
  models: Record<Role, ModelChoice>;
  /** `${chatId}:${messageId}` of a message we sent about a task. Lets a reply carry its task. */
  sent: Map<string, TaskId>;
  /** chatId of a chat where we asked "which task did you mean?" and wait for the pick. */
  clarify: Map<number, { text: string; candidates: TaskId[] }>;
};

export interface EventStore {
  append(body: EventBody): Event;
  state(): State;
  events(filter?: { taskId?: TaskId; afterSeq?: number }): Event[];
  /** Returns an unsubscribe function. Listeners run after the state is updated. */
  subscribe(listener: (event: Event) => void): () => void;
}

// ---------- channels ----------

export type Inbound = {
  channel: ChannelRef;
  messageId: number;
  text: string;
  replyToMessageId?: number;
};

export interface Channel {
  /** Resolves when `signal` aborts. Calls `onInbound` once per message, in order. */
  run(onInbound: (message: Inbound) => Promise<void>, signal: AbortSignal): Promise<void>;
  send(to: ChannelRef, text: string, opts?: { replyTo?: number }): Promise<{ messageId: number }>;
  /** A per-task thread in the chat, or undefined when the chat cannot have threads. */
  openThread(chatId: number, title: string): Promise<number | undefined>;
}

// ---------- which task does a message belong to ----------

export type Resolution =
  | { kind: 'existing'; taskId: TaskId }
  | { kind: 'new' }
  | { kind: 'ask'; candidates: TaskId[] };

/** The fuzzy part of resolving. Used only when thread and reply do not settle it. */
export interface Judge {
  whichTask(text: string, open: Task[]): Promise<{ taskId?: TaskId; confidence: number }>;
  /** A short name for a new task, 2 to 4 words. */
  nameTask(request: string): Promise<string>;
  /** The separate tasks one message asks for, each worded to stand alone. One entry when it asks for one thing. */
  splitTasks(text: string): Promise<string[]>;
}

// ---------- running tasks ----------

/** Messages from the person to a running task. */
export interface Inbox {
  /** Everything that arrived since the last call; empty when nothing did. */
  drain(): string[];
  /** Waits for the next message. Rejects when `signal` aborts. */
  next(signal: AbortSignal): Promise<string>;
}

export type TaskOutcome =
  | { kind: 'done'; answer: string }
  | { kind: 'failed'; error: string }
  | { kind: 'stopped' };

export type RunTaskDeps = {
  task: Task;
  complete: (req: ModelRequest) => Promise<ModelReply>;
  browser: BrowserProvider;
  /** Record a step-level event (browser.opened, step.model, step.action, anomaly, task.asked). */
  emit: (body: EventBody) => void;
  inbox: Inbox;
  signal: AbortSignal;
  maxSteps: number;
  /** Context size of the endpoint this task's model runs on. */
  contextTokens: number;
  /** Records the agent's task, turn and tool spans (CATScan). Absent: nothing is recorded. */
  telemetry?: Telemetry;
};

/** The gateway's handle on running work. */
export interface TaskControl {
  start(taskId: TaskId): void;
  deliver(taskId: TaskId, text: string): void;
  stop(taskId: TaskId): void;
}
