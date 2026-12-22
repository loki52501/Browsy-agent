// Shared data shapes and module boundaries for Browsy slice 1.
// Types only: no logic lives here. Every module imports its shapes from this file.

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

/** A payment as the provider reports it. The card itself never appears here. */
export type PaymentState = {
  id: string;
  status: string;
  /** Links for the person only: never recorded, logged or shown. */
  approvalUrl: string | null;
  connectionUrl: string | null;
  errorCode: string | null;
};
export type PaymentRequest = { amount: string; currency: string; merchantName: string; merchantUrl: string; description: string; idempotencyKey: string };

/** Paying with a temporary card from the person's wallet (Notte with Stripe Link), each spend approved by them. */
export interface Payments {
  readonly mode: 'test' | 'live';
  /** The wallet connection: 'connected', or a link for the person to connect it. */
  connection(): Promise<{ status: string; connectionUrl: string | null; phrase: string | null }>;
  connect(): Promise<{ status: string; connectionUrl: string | null; phrase: string | null }>;
  request(payment: PaymentRequest): Promise<PaymentState>;
  get(id: string): Promise<PaymentState>;
  /** Fills one card field from the session's vault (number, holder, expiry, CVV): the agent never sees the card. */
  fillCard(field: 'number' | 'holder' | 'expiry' | 'cvv'): Promise<{ ok: boolean; message: string }>;
}

/** One picture of a live browser's page: a JPEG, base64. Never recorded. */
export type ScreenFrame = { jpeg: string; width: number | null; height: number | null; at: number };

export interface BrowserSession {
  readonly liveViewUrl?: string;
  /** The provider's id for this browser (a Notte session id): where its spans ran, and the handle to its replay. */
  readonly sessionId?: string;
  /**
   * Pictures of the page as it changes (CDP screencast), for CATScan's live view: view only, nothing
   * goes back to the browser. Resolves with the function that stops it.
   */
  screencast?(onFrame: (frame: ScreenFrame) => void): Promise<() => Promise<void>>;
  /** Asks the provider to solve the CAPTCHA on the page (Notte's captcha_solve). */
  solveCaptcha?(captchaType?: string): Promise<{ solved: boolean; message: string; code: string | null }>;
  /**
   * A fresh link to this browser for the person to use it themselves (Notte's viewer: full control,
   * about 15 minutes). Only ever sent to the person's own chat, never recorded, logged or shown.
   */
  liveLink?(): Promise<string | null>;
  /** The provider's way to pay with a temporary card the person approves (Notte with Stripe Link). */
  readonly payments?: Payments;
  /**
   * Fills one field of a login from the session's vault (Notte's placeholders): the real value goes in
   * inside the browser, and never passes through Browsy, the model or the log.
   */
  vaultFill?(field: VaultField, selector: string): Promise<{ ok: boolean; message: string }>;
  observe(): Promise<Observation>;
  act(action: Action): Promise<ActResult>;
  close(): Promise<void>;
}

export type OpenOptions = { label?: string; chatId?: number };
/** The parts of a login a vault holds (Notte: an email or a username, a password, and a 2FA secret for its codes). */
export type VaultField = 'username' | 'email' | 'password' | 'mfa';

export interface BrowserProvider {
  readonly name: string;
  /**
   * `label` names the agent on its pointer in the page, so a watcher can tell whose browser it is.
   * `chatId`: whose request this browser serves; a Notte browser then carries that person's vault.
   */
  open(signal?: AbortSignal, opts?: OpenOptions): Promise<BrowserSession>;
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
  /** The ended task this one follows up: a reply to it, carried with its request and answer. */
  follows?: TaskId;
  createdAt: number;
  updatedAt: number;
};

// ---------- events: the single source of truth ----------

export type EventBody =
  | { type: 'task.created'; taskId: TaskId; title: string; request: string; channel: ChannelRef; model: ModelChoice; follows?: TaskId }
  | { type: 'task.thread'; taskId: TaskId; threadId: number }
  | { type: 'task.started'; taskId: TaskId }
  | { type: 'task.message'; taskId: TaskId; text: string }
  /** A progress note to the person while the task runs: what it is doing or has found. */
  | { type: 'task.update'; taskId: TaskId; text: string }
  /** `replyToApprove`: asked again because a yes came that was not a reply to the question; only a reply approves a stop. */
  | { type: 'task.asked'; taskId: TaskId; question: string; replyToApprove?: true }
  /** A message passed on to the task while its question stays open. */
  | { type: 'task.steered'; taskId: TaskId }
  /** The task waits for a place among the tasks that run at once; `waitingOn` are the running tasks waiting on the person. */
  | { type: 'task.queued'; taskId: TaskId; waitingOn: TaskId[] }
  /** A browser closed while its agent waited for the person; the step is redone after the answer. */
  | { type: 'browser.gone'; taskId: TaskId }
  | { type: 'task.stop_requested'; taskId: TaskId; by: 'telegram' | 'panel' }
  | { type: 'task.done'; taskId: TaskId; answer: string }
  | { type: 'task.failed'; taskId: TaskId; error: string }
  /** `restarted`: the service stopped or crashed while the task ran; it is not run again by itself. */
  | { type: 'task.stopped'; taskId: TaskId; restarted?: true }
  | { type: 'browser.opened'; taskId: TaskId; provider: string; liveViewUrl?: string }
  // step.model, step.action and anomaly were written by the first agent loop. Nothing writes them now; logs that hold them still replay.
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
  /** One tool call of any agent of the task, and how it went. `agent` is the session's path, such as /dune/seats-3pm. */
  | { type: 'step.tool'; taskId: TaskId; step: number; agent: string; tool: string; args: Record<string, unknown>; ok: boolean; output: string }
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
  /** A file the person attached, already saved. */
  file?: ReceivedFile;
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
  /** A short chat reply when the message is small talk that needs no task (a greeting, thanks, how are you); undefined when it asks for something to be done or looked up. */
  converse?(text: string, about?: { name?: string }): Promise<string | undefined>;
}

// ---------- running tasks ----------

/** The gateway's handle on running work. */
export interface TaskControl {
  start(taskId: TaskId): void;
  /** `direct`: the message replies to one of the task's messages or is in its thread, so it can answer the task's question. */
  deliver(taskId: TaskId, text: string, opts?: { direct?: boolean }): void;
  stop(taskId: TaskId): void;
}

// =====================================================================
// Frozen shapes for the class board, sections 4 and 5 (frozen 2026-12-21).
// Builders implement these; changing one needs the lead's say-so.
// =====================================================================

export type SessionId = string & { readonly __brand: 'SessionId' };
export type FlagId = string & { readonly __brand: 'FlagId' };
export type FixId = string & { readonly __brand: 'FixId' };

/** The three uses of one Agent class. A level is a different set of tools, nothing more. */
export type Level = 'orchestrator' | 'subordinate' | 'worker';
export const LEVELS: readonly Level[] = ['orchestrator', 'subordinate', 'worker'];

/** Only set when the owner asks for one. Absent means no limit. */
export type Budget = { tokens?: number; costUsd?: number; steps?: number; ms?: number };

export type Usage = { input: number; output: number; cached?: number; costUsd: number; ms: number };

// ---------- items: what a session holds and a model reads ----------

export type Item =
  | { kind: 'message'; role: 'user' | 'assistant'; text: string; at: number }
  /** Provider-opaque reasoning, passed back to the same provider untouched. */
  | { kind: 'reasoning'; provider: string; sealed: unknown; at: number }
  | { kind: 'tool_call'; id: string; name: string; args: Record<string, unknown>; at: number }
  | { kind: 'tool_result'; callId: string; result: ToolResult; at: number }
  | { kind: 'summary'; text: string; replaces: number; at: number };

// ---------- Tool ----------

export type ToolFamily = 'browser' | 'team' | 'you' | 'reading' | 'recipe' | 'code' | 'search';
/** Everywhere, one site (host), or a kind of site such as 'flights'. */
export type ToolScope = { kind: 'everywhere' } | { kind: 'site'; host: string } | { kind: 'kind'; siteKind: string };

/** A browser target: an element ref from the latest read, or a point in CSS pixels. */
export type Target = { ref: string } | { x: number; y: number };

/** Why a tool stopped for the person. Paying and passwords are decided in the tool, never in a prompt. */
export type StopReason = 'paying' | 'password' | 'needs_yes' | 'question';

export type ToolResult =
  | { kind: 'ok'; output: string; changed?: string; data?: unknown }
  | { kind: 'error'; errorClass: string; message: string }
  /** The tool would pay, type a password, or needs a yes: nothing was done. */
  | { kind: 'needs_you'; reason: StopReason; question: string; actionId: string }
  /** Answers later (a started agent, a long job): wait on `handle`. */
  | { kind: 'later'; handle: string };

export type CheckResult = { ok: true } | { ok: false; message: string };

/** What a tool may use while it runs. Supplied by the session; telemetry is wrapped around it. */
/** A script for the agent's computer. It runs there, never in the service. */
export type ComputerScript = { language: 'python' | 'node' | 'sh'; script: string; timeoutSeconds?: number };

/** The agent's computer (src/computer) as a tool reaches it: one smol machine for the request's owner. */
export interface AgentComputer {
  /** Rejects with the reason when the computer cannot be had now (the machine is busy, or smol is out of reach). */
  get(): Promise<{
    /** The smol machine and its owner's key (a hash, never the user's id): where the work ran. */
    machine?: { id: string; owner: string };
    folder(session: string): string;
    run(session: string, script: ComputerScript): Promise<{ stdout: string; stderr: string; exitCode: number; durationMs: number }>;
    putFile(path: string, body: string | Uint8Array): Promise<void>;
    getFile(path: string): Promise<string | null>;
  }>;
}

export type ToolContext = {
  session: SessionId;
  path: string;
  level: Level;
  signal: AbortSignal;
  /** The worker's browser; absent for levels and tools that have none. */
  browser?: BrowserSession;
  /** Set when the person said yes to this exact action (see Session.approve). */
  approved?: string;
  /** The request owner's computer; absent when the service has none. */
  computer?: AgentComputer;
  /**
   * Tells the person something privately in their own chat: a link that must not be recorded (a live
   * browser link, a payment approval). Never written to the event log, spans or the service's output.
   */
  tellPerson?: (text: string) => Promise<void>;
  /** The chat whose request this is. A tool reaches only that person's files; absent, it reaches none. */
  chatId?: number;
};

export interface Tool<A extends Record<string, unknown> = Record<string, unknown>> {
  readonly name: string;
  readonly description: string;
  /** JSON schema of the arguments. */
  readonly inputs: Record<string, unknown>;
  readonly family: ToolFamily;
  readonly levels: readonly Level[];
  readonly scope: ToolScope;
  readonly needsYes: boolean;
  readonly answersLater: boolean;
  /** A tool the model's provider runs inside the model call (Anthropic's `web_search_20250305`): offered by that type, never run here. */
  readonly server?: string;
  /** Valid inputs, allowed at this level, a code action within 5 lines. Pure: does nothing. */
  check(args: A, ctx: Pick<ToolContext, 'level'>): CheckResult;
  run(args: A, ctx: ToolContext): Promise<ToolResult>;
}

export interface ToolRegistry {
  add(tool: Tool): void;
  get(name: string): Tool | undefined;
  /** The tools a level may use on a site or sites; a worker also gets use_recipe for their recipes. */
  forLevel(level: Level, site?: string | string[]): Tool[];
}

// ---------- Model ----------

export type ModelKind = 'claude' | 'openai' | 'chat';

export type ModelSupports = { steering: boolean; answerLaterTools: boolean; ownBrowserTools: boolean };

export type CompleteRequest = {
  instructions: string;
  items: Item[];
  tools: Tool[];
  /** JSON schema of the final answer, when the agent has an output shape. */
  output?: Record<string, unknown>;
  signal?: AbortSignal;
};

export type CompleteReply = {
  /** New items: assistant messages, reasoning, tool calls. Tool calls use our tool names. */
  items: Item[];
  usage: Usage;
  stop: 'end' | 'tool' | 'length';
};

export interface Model {
  readonly name: string;
  readonly kind: ModelKind;
  readonly contextTokens: number;
  /** USD per million tokens: fresh input, output, a cache read (`cached`) and a cache write (`written`). */
  readonly price: { input: number; output: number; cached?: number; written?: number };
  readonly supports: ModelSupports;
  complete(req: CompleteRequest): Promise<CompleteReply>;
  /** The provider's own tool form (Claude browser toolset, OpenAI functions or computer tool, plain functions). */
  present(tools: Tool[]): unknown[];
  /** Shorter items that keep what the next turn needs. */
  compact(items: Item[]): Promise<Item[]>;
}

// ---------- Outcome (the checker) ----------

export type Verdict = { verdict: 'pass' | 'needs_revision'; feedback: string };

/** What the checker sees: the request, the answer, and the final page read fresh. Never the agent's reasoning. */
export type FinishedTurn = {
  request: string;
  answer: string;
  page?: Observation;
  /** What this turn's web searches returned: the evidence for an answer that came from search. */
  searches?: string;
};

export interface Outcome {
  readonly rubric: string;
  /** 1 to 10. */
  readonly maxTries: number;
  evaluate(turn: FinishedTurn): Promise<Verdict>;
}

// ---------- Agent and Session ----------

export type TeamSetting = { on: false } | { on: true; atOnce: number };

export type AgentSpec = {
  name: string;
  level: Level;
  instructions: string;
  model: Model;
  tools: Tool[];
  /** Instructions loaded when needed, by name. */
  skills?: Record<string, string>;
  output?: Record<string, unknown>;
  team: TeamSetting;
  budget?: Budget;
};

export type SessionStatus = 'idle' | 'working' | 'needs_you' | 'done' | 'failed' | 'stopped';

/** `askedAt`: when the person was asked (ms), so waiting questions are shown in the order they were asked. */
export type PendingAction = { id: string; tool: string; args: Record<string, unknown>; reason: StopReason; question: string; askedAt: number };

export type Turn = { n: number; items: Item[]; startedAt: number; endedAt?: number };

export type SessionResult =
  | { kind: 'done'; answer: string; data?: unknown }
  | { kind: 'needs_you'; question: string }
  | { kind: 'failed'; error: string }
  | { kind: 'stopped'; by: 'you' | 'stuck' };

/**
 * A worker's report that it is stuck. It is held, its browser kept open, until its parent sends it a
 * message. `n` counts the worker's reports; `by` says whether it said so or the supervisor found it.
 * `browser` is 'gone' when the browser closed while the worker was held.
 */
export type StuckReport = { what: string; tried: string; url: string; by: 'worker' | 'supervisor'; n: number; at: number; browser: 'open' | 'gone' | 'none' };

export type SessionEvent =
  | { type: 'status'; session: SessionId; status: SessionStatus }
  | { type: 'stuck'; session: SessionId; report: StuckReport }
  | { type: 'item'; session: SessionId; item: Item }
  | { type: 'child'; session: SessionId; child: SessionId; path: string }
  | { type: 'waiting'; session: SessionId; action: PendingAction }
  /** The browser of a session waiting for the person closed. */
  | { type: 'browser_gone'; session: SessionId }
  | { type: 'verdict'; session: SessionId; verdict: Verdict; try: number }
  | { type: 'warning'; session: SessionId; note: string }
  | { type: 'ended'; session: SessionId; result: SessionResult };

export interface Session {
  readonly id: SessionId;
  readonly parent?: SessionId;
  /** Like /root/dune/seats-3pm. */
  readonly path: string;
  readonly level: Level;
  status(): SessionStatus;
  turns(): Turn[];
  waiting(): PendingAction[];
  usage(): Usage;
  /** Steers a working session; starts a turn on an idle one. */
  send(message: string): void;
  cancel(): void;
  approve(actionId: string): void;
  reject(actionId: string, why?: string): void;
  setOutcome(outcome: Outcome): void;
  /** Replays past events, then follows new ones until the session ends. */
  events(): AsyncIterable<SessionEvent>;
  items(): Item[];
  /** Resolves when the current turn ends. */
  result(): Promise<SessionResult>;
  /** The report of a worker held because it is stuck; undefined when it is not held. */
  stuck?(): StuckReport | undefined;
  /**
   * A look at a held worker's browser that changes nothing on the page: the page as the worker reads
   * it, a screenshot, and the page's HTML as it stands (not scrolled), for a script.
   */
  look?(): Promise<{ page: string; image?: unknown; html?: string }>;
}

export type StartOptions = { parent?: Session; slug?: string; signal?: AbortSignal; browser?: BrowserProvider; computer?: AgentComputer; tellPerson?: (text: string) => Promise<void>; chatId?: number };

export interface Agent {
  readonly spec: AgentSpec;
  start(input: string, opts?: StartOptions): Session;
  /** This agent as a tool another agent can call (answers later). */
  asTool(): Tool;
}

// ---------- memory ----------

export interface TaskMemory {
  items(): Item[];
  append(item: Item): void;
  /** The items that fit in `limitTokens`, newest kept, summary first. */
  forModel(limitTokens: number): Item[];
  compact(model: Model): Promise<void>;
}

export type UserProfile = { chatId: number; name?: string; callMe?: string };
export type Note = { path: string; content: string; revision: number; updatedAt: number };
export type HistoryHit = { session: SessionId; item: number; snippet: string };

export interface UserMemory {
  getProfile(): Promise<UserProfile>;
  setProfile(patch: Partial<Omit<UserProfile, 'chatId'>>): Promise<UserProfile>;
  preferences(): Promise<Record<string, unknown>>;
  setPreference(key: string, value: unknown): Promise<void>;
  /** Plain text match. Search by meaning is a later slice. */
  searchNotes(query: string): Promise<Note[]>;
  readNote(path: string): Promise<Note | undefined>;
  writeNote(path: string, content: string): Promise<Note>;
  searchHistory(query: string): Promise<HistoryHit[]>;
  forget(target: { note: string } | { preference: string }): Promise<void>;
}

/** A file the person sent. `path` is where it was saved; the agent reads it with a reading tool. */
export type ReceivedFile = { name: string; mime: string; bytes: number; path: string };

// ---------- watch and fix ----------

export type FlagKind = 'stall' | 'loop' | 'over_baseline' | 'failed_check' | 'your_correction' | 'error';
export type Flag = {
  id: FlagId;
  task: TaskId;
  site?: string;
  kind: FlagKind;
  severity: 'low' | 'medium' | 'high';
  /** Span ids that show it. */
  evidence: string[];
  /** fixed: a site note or recipe now covers it. reported: a bug report is kept for the owner. failed: no fix could be made (the log says why). */
  status: 'open' | 'fixing' | 'fixed' | 'reported' | 'failed' | 'dismissed';
  at: number;
};

export type FixKind = 'site_note' | 'recipe' | 'bug_report';
export type Fix = {
  id: FixId;
  flag: FlagId;
  kind: FixKind;
  /** What went wrong, in plain words. */
  what: string;
  change: string;
  status: 'proposed' | 'testing' | 'accepted' | 'rejected';
};

export type SiteNote = { site: string; text: string; from?: FixId; at: number };

export type TraceFilter = { site?: string; since?: number; status?: string; limit?: number };

export interface TraceSource {
  readonly kind: 'catscan' | 'traceroot';
  getTrace(task: TaskId): Promise<unknown>;
  getPayload(span: string): Promise<unknown>;
  search(filter: TraceFilter): Promise<unknown[]>;
  findings(since: number): Promise<Flag[]>;
}

export type Baseline = { site: string; job: string; steps: number; tokens: number; ms: number; runs: number };

export interface Monitor {
  watch(span: unknown): void;
  judge(task: TaskId): Promise<Flag[]>;
  raise(flag: Flag): void;
  warn(session: SessionId, note: string): void;
  flags(): Flag[];
}

// ---------- recipes ----------
// A recipe is a saved way through one job on one site, as data. One replayer of ours carries it out;
// nothing in a recipe is imported, evaluated or executed in the service.

export type RecipeId = string & { readonly __brand: 'RecipeId' };

/** Written in the recipe, or the name of one of the recipe's inputs, filled in when it is used. */
export type StepValue = { text: string } | { input: string };

/** An element found by its role and name, as observe() reports them (button "Search"). Never a ref or a position. */
export type StepTarget = { role: string; name: StepValue };

/** One line of a recipe. Paying and passwords are not steps: the core tools' stops refuse them as they would for an agent. */
export type Step =
  | { kind: 'go_to'; url: StepValue }
  /**
   * `optional` is only for dismissing things, such as a pop-up's close button or a cookie banner's
   * "Not now": when the target has not come within a few seconds, the step is skipped and the replay
   * goes on. The safety check refuses it on any other kind of step, and on a target not named as a dismissal.
   */
  | { kind: 'click'; target: StepTarget; optional?: true }
  | { kind: 'type'; target: StepTarget; value: StepValue; submit?: boolean }
  /**
   * Picks an option: a select box's value, or else the option the step before it made appear (typing
   * into the box, or clicking it) whose name holds the value, nearest the box: below it first, above
   * it if none is below. An element already on the page before that step is never taken.
   */
  | { kind: 'choose'; target: StepTarget; value: StepValue }
  | { kind: 'scroll'; direction: 'up' | 'down' }
  /** Waits until the target is on the page, or the text is in it. */
  | { kind: 'wait_for'; target?: StepTarget; text?: StepValue }
  /** Adds the page's text, or one element's, to what the recipe returns. */
  | { kind: 'read'; target?: StepTarget }
  /** The page as it stands, saved in the session's folder on the agent's computer, at a plain relative path. */
  | { kind: 'save_file'; path: string }
  /** Script text run on the agent's computer, never in the service. What it prints is added to what the recipe returns. Python unless said. */
  | { kind: 'run_script'; script: string; language?: 'python' | 'node' | 'sh' };
export type StepKind = Step['kind'];

export type RecipeInput = { name: string; description: string; required: boolean };
export type RecipeStatus = 'draft' | 'trial' | 'trusted' | 'retired';
/** Where a test run starts, the inputs it uses, and the text that must be on the page at the end. */
export type RecipeTestSpec = { startUrl: string; inputs: Record<string, string>; success: string };

/** One immutable version. A change is a new version, never an edit in place. */
export type Recipe = {
  id: RecipeId;
  name: string;
  version: number;
  scope: ToolScope;
  /** What went wrong without it, in plain words. */
  problem: string;
  description: string;
  inputs: RecipeInput[];
  steps: Step[];
  test: RecipeTestSpec;
  status: RecipeStatus;
  score: { uses: number; passed: number };
  on: boolean;
  from: { fix?: FixId; trace?: string };
  createdAt: number;
};

/** Where a replay stopped: the step that did not fit the page, by its number from 1. */
export type ReplayStop = { step: number; kind: StepKind; reason: string };

/**
 * Our fixed code that carries a recipe out through the core browser tools, so their stops apply.
 * For each step: find the target, act, look at the page. A step that does not fit ends the replay
 * with an error that names it, and the agent carries on by hand from where it stopped. At the end
 * the success text must be on the page.
 */
export interface Replayer {
  replay(recipe: Recipe, inputs: Record<string, string>, ctx: ToolContext): Promise<ToolResult>;
}

export type RecipeTestRun = { n: number; passed: boolean; detail: string; ms: number };

export interface RecipeTest {
  readonly recipe: Recipe;
  /** Refuses paying, passwords, sending, deleting and other sites, read from the steps. */
  safetyCheck(recipe: Recipe): CheckResult;
  /** Three replays, each in a fresh browser behind the fence. */
  run(): Promise<RecipeTestRun[]>;
  /** Pass only on three of three. */
  verdict(runs: RecipeTestRun[]): 'pass' | 'fail';
}

export interface RecipeLibrary {
  /** Recipes on and not retired (newest version of each name), and notes, for the next agent on this site. */
  forSite(site: string, siteKind?: string): Promise<{ recipes: Recipe[]; notes: SiteNote[] }>;
  publish(recipe: Omit<Recipe, 'id' | 'version' | 'score' | 'createdAt'>): Promise<Recipe>;
  setStatus(id: RecipeId, status: RecipeStatus): Promise<void>;
  retire(name: string): Promise<void>;
  record(id: RecipeId, passed: boolean): Promise<void>;
  setOn(target: { id: RecipeId } | 'all', on: boolean): Promise<void>;
  addNote(note: SiteNote): Promise<void>;
}
