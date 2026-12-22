// One agent's conversation, as a state machine over SessionStatus. A turn runs from a message to an
// answer; inside it one loop repeats: read the inbox, call the model, run the tool calls in order.
//
//   idle | done | failed | stopped ── send ──────────────────────▶ working    (a new turn)
//   working ── send ──▶ working                                               (the message is read at the next model call)
//   working ── a tool or a blocked page needs the person ────────▶ needs_you
//   needs_you ── approve | reject | send ────────────────────────▶ working
//   working ── an answer with no tool call ──────────────────────▶ done       (after the Outcome checker, if one is set)
//   working ── the model or the browser breaks ──────────────────▶ failed
//   working ── three detector warnings in a row not heeded ──────▶ stopped    (by 'stuck')
//   working | needs_you ── cancel ───────────────────────────────▶ stopped    (by 'you')
//
// A session is the handle on its whole subtree: events(), waiting(), approve(), reject() and usage()
// cover the agents started under it, and ending its turn stops them.
import { randomUUID } from 'node:crypto';
import { LEVELS } from '../contracts.ts';
import type {
  Agent,
  AgentSpec,
  Anomaly,
  BrowserProvider,
  BrowserSession,
  Budget,
  Item,
  Level,
  Observation,
  OpenOptions,
  Outcome,
  PendingAction,
  Session,
  SessionEvent,
  SessionId,
  SessionResult,
  SessionStatus,
  AgentComputer,
  StuckReport,
  StartOptions,
  StepRecord,
  TaskMemory,
  Tool,
  ToolResult,
  Turn,
  Usage,
} from '../contracts.ts';
import { browserWhere, siteOf } from '../monitor/model.ts';
import { NOOP_TELEMETRY, type Telemetry } from '../monitor/Telemetry.ts';
import { detect, effectOf, pageAnomaly, remedyFor, sigOf } from './detectors.ts';
import { LOG_IN_TOOL } from '../tools/login.ts';
import { TeamRefusal, type TeamContext, type TeamHost } from './team.ts';
import type { PageRead, PageSession } from '../browser/page.ts';
import { renderPage } from '../tools/render.ts';
import { searchEvidence } from '../tools/search.ts';

export type AgentDeps = {
  /** Records each agent's task, turn and tool spans (CATScan). Absent: nothing is recorded. */
  telemetry?: Telemetry;
  /** The agents this one may start through its team tool. */
  members?: Agent[];
  /** Started, by name, in place of a member when the start replaces a worker stuck twice: the same agent on the lead model. */
  fresh?: Agent[];
  /** The checker for every session of this agent, until setOutcome gives a session another. */
  outcome?: Outcome;
  /** What the model reads back at each call. Absent: every item, compacted by the model near its context size. */
  memory?: () => TaskMemory;
  now?: () => number;
  /** How often a worker held as stuck looks at its page to keep the browser alive. Default 4 minutes (Notte's idle limit is 30). */
  keepAliveMs?: number;
};

/** An agent as its sessions use it: the spec, and the tools its level really gets. */
export type SessionSetup = { spec: AgentSpec; tools: Tool[]; deps: AgentDeps };

/** An anomaly type raised in the last few actions is not raised again. */
const COOLDOWN_ACTIONS = 3;
/** Detector warnings in a row, with no progress between them, that end the turn as stuck. */
const STUCK_AFTER = 3;
/** Notte closes a browser left idle for 30 minutes; a held worker looks at its page this often to keep it. */
const KEEPALIVE_MS = 4 * 60_000;
const STUCK: ReadonlySet<Anomaly['type']> = new Set(['loop', 'oscillation', 'error_streak', 'stall']);
const PROGRESS: ReadonlySet<StepRecord['effect']> = new Set(['navigated', 'new_tab', 'changed']);
/** A rough size: about four characters to a token. */
const CHARS_PER_TOKEN = 4;
/** Compact the conversation when it passes this share of the model's context. */
const COMPACT_AT = 0.6;
const MAX_TRIES = 10;
const AT_REST: ReadonlySet<SessionStatus> = new Set(['done', 'failed', 'stopped']);

const OUT_OF_BUDGET =
  'You have used all of your budget. Do not call any tool. Reply with the best answer you have so far, and say plainly what you could not finish.';

/** What each part of a budget is measured against. */
const SPENT: { [K in keyof Budget]-?: (used: { usage: Usage; steps: number; ms: number }) => number } = {
  tokens: (used) => used.usage.input + used.usage.output,
  costUsd: (used) => used.usage.costUsd,
  steps: (used) => used.steps,
  ms: (used) => used.ms,
};

type Ended = Exclude<SessionResult, { kind: 'needs_you' }>;
type ToolCallItem = Extract<Item, { kind: 'tool_call' }>;
type Failure = Extract<ToolResult, { kind: 'error' }>;
/** What the person did about a parked action. `browserGone`: the browser closed while it waited, and a new one is open. */
type Decision = ({ kind: 'approved' } | { kind: 'rejected'; why?: string } | { kind: 'said'; text: string }) & { browserGone?: true };
type Step = { kind: 'acted' } | { kind: 'answer'; answer: string } | { kind: 'stuck' };

type Deferred<T> = { readonly promise: Promise<T>; done: boolean; resolve(value: T): void };
function deferred<T>(): Deferred<T> {
  let settle!: (value: T) => void;
  const self: Deferred<T> = {
    promise: new Promise<T>((resolve) => (settle = resolve)),
    done: false,
    resolve(value) {
      self.done = true;
      settle(value);
    },
  };
  return self;
}

/** The turn in flight: working, or parked on the person. */
type LiveTurn = {
  record: Turn;
  /** The message that started it: what the checker reads as the request. */
  request: string;
  abort: AbortController;
  /** Resolves each time the turn comes to rest: parked, then ended. */
  rest: Deferred<SessionResult>;
  result?: Ended;
  /** What the detectors read. */
  records: StepRecord[];
  raised: { i: number; anomaly: Anomaly }[];
  strikes: number;
  /** Set once a warning of this model reply has counted: the model cannot heed a warning before it has read it. */
  struck: boolean;
  /** The last result of each call signature, to tell a repeat that changed nothing. */
  outputs: Map<string, string>;
};

/** Settles with `work`, or rejects as soon as `signal` aborts, so a stop never waits for a slow call. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const LABEL_CHARS = 80;
/** What a call did, in the tool's own first line: `click e12 (button "Count"): ok.` */
const labelOf = (result: ToolResult): string | undefined => {
  const said = result.kind === 'ok' ? result.output : result.kind === 'error' ? result.message : result.kind === 'later' ? `started ${result.handle}` : '';
  return said.split('\n', 1)[0]?.trim().slice(0, LABEL_CHARS) || undefined;
};
const failure = (errorClass: string, message: string): Failure => ({ kind: 'error', errorClass, message });
const userMessage = (text: string, at: number): Item => ({ kind: 'message', role: 'user', text, at });
const sizeOf = (items: Item[]): number => JSON.stringify(items).length / CHARS_PER_TOKEN;
const plus = (a: Usage, b: Usage): Usage => ({
  input: a.input + b.input,
  output: a.output + b.output,
  cached: (a.cached ?? 0) + (b.cached ?? 0),
  costUsd: a.costUsd + b.costUsd,
  ms: a.ms + b.ms,
});

/** A path segment: lower case words joined by dashes. */
export function slugOf(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'agent';
}

function plainMemory(): TaskMemory {
  let items: Item[] = [];
  return {
    items: () => items,
    append: (item) => void items.push(item),
    forModel: () => items,
    async compact(model) {
      items = await model.compact(items);
    },
  };
}

const BROWSER_CLOSED = 'The browser closed while you waited for the person, so a new one is open on a blank page.';

/**
 * What a decided action gives the model, or undefined when the person said yes and the tool should now run.
 * A yes given while the browser closed runs nothing: the step is redone in the new browser, and stops for the person again.
 */
function answerTo(action: Pick<PendingAction, 'reason'>, decision: Decision): ToolResult | undefined {
  const result = decidedResult(action, decision);
  if (!decision.browserGone) return result;
  if (!result) return failure('browser_closed', `${BROWSER_CLOSED} Nothing was done: go back to the page and do the step again.`);
  if (result.kind === 'ok') return { ...result, output: `${result.output}\n${BROWSER_CLOSED} Go back to the page before you go on.` };
  return result.kind === 'error' ? { ...result, message: `${result.message} ${BROWSER_CLOSED}` } : result;
}

function decidedResult(action: Pick<PendingAction, 'reason'>, decision: Decision): ToolResult | undefined {
  const asked = action.reason === 'question';
  if (decision.kind === 'approved') return asked ? { kind: 'ok', output: 'The person said yes.' } : undefined;
  if (decision.kind === 'said' && asked) return { kind: 'ok', output: `The person replied: ${decision.text}` };
  // Words in place of a yes to an action are a no, with the words as the reason.
  const why = decision.kind === 'said' ? decision.text : decision.why;
  return failure('rejected', `The person said no${why ? `: ${why}` : ''}. Nothing was done.`);
}

export class BrowsySession implements Session, TeamHost {
  readonly id = randomUUID() as SessionId;
  readonly parent?: SessionId;
  readonly path: string;
  readonly level: Level;

  private readonly setup: SessionSetup;
  private readonly telemetry: Telemetry;
  private readonly now: () => number;
  private readonly above: BrowsySession | undefined;
  private readonly provider: BrowserProvider | undefined;
  /** The request owner's computer, passed down to every agent of the request. */
  readonly computer: AgentComputer | undefined;
  /** The private line to the person (src/runner.ts tellPrivately), passed down to every agent of the request. */
  readonly tellPerson: ((text: string) => Promise<void>) | undefined;
  /** The chat whose request this is, passed down to every agent of the request. */
  readonly chatId: number | undefined;
  private readonly memory: TaskMemory;
  private readonly history: Item[] = [];
  private readonly past: Turn[] = [];
  private readonly log: SessionEvent[] = [];
  private readonly inbox: string[] = [];
  private readonly kids: BrowsySession[] = [];

  private state: SessionStatus = 'idle';
  private live: LiveTurn | undefined;
  private parked: { action: PendingAction; decide(decision: Decision): void } | undefined;
  private outcome: Outcome | undefined;
  /** The newest turn's rest: what result() waits for. */
  private rest = deferred<SessionResult>();
  private news = deferred<void>();
  private mail = deferred<void>();
  /** Turns run one after another: a new one starts when the one before has let go of the browser. */
  private queue: Promise<void> = Promise.resolve();
  private spent: Usage = { input: 0, output: 0, cached: 0, costUsd: 0, ms: 0 };
  private browser: BrowserSession | undefined;
  private page: Observation | undefined;
  /** Set while this worker is held as stuck, waiting for its parent's message. */
  private stuckReport: StuckReport | undefined;
  private stuckCount = 0;
  private asked = 0;
  /** How many of this session's agents are running a turn, and the ones waiting for a place, first come first. */
  private places = 0;
  private readonly line: (() => void)[] = [];
  private compactFloor = 0;

  constructor(setup: SessionSetup, input: string, opts: StartOptions = {}) {
    this.setup = setup;
    this.telemetry = setup.deps.telemetry ?? NOOP_TELEMETRY;
    this.now = setup.deps.now ?? Date.now;
    this.memory = setup.deps.memory?.() ?? plainMemory();
    this.outcome = setup.deps.outcome;
    this.level = setup.spec.level;
    const parent = opts.parent;
    if (parent !== undefined && !(parent instanceof BrowsySession)) throw new TeamRefusal('An agent can only be started under a Browsy session.');
    this.above = parent;
    this.parent = parent?.id;
    this.provider = opts.browser ?? parent?.provider;
    this.computer = opts.computer ?? parent?.computer;
    this.tellPerson = opts.tellPerson ?? parent?.tellPerson;
    this.chatId = opts.chatId ?? parent?.chatId;
    this.path = parent ? parent.admit(this, opts.slug ?? setup.spec.name) : `/${slugOf(opts.slug ?? 'root')}`;
    opts.signal?.addEventListener('abort', () => this.cancel(), { once: true });
    if (input.trim() !== '') this.send(input);
    if (opts.signal?.aborted) this.cancel();
  }

  // ---------- reading ----------

  status(): SessionStatus {
    return this.state;
  }

  turns(): Turn[] {
    return [...this.past];
  }

  items(): Item[] {
    return [...this.history];
  }

  waiting(): PendingAction[] {
    return [...(this.parked ? [this.parked.action] : []), ...this.kids.flatMap((kid) => kid.waiting())];
  }

  usage(): Usage {
    return this.kids.reduce((sum, kid) => plus(sum, kid.usage()), this.spent);
  }

  result(): Promise<SessionResult> {
    return this.rest.promise;
  }

  async *events(): AsyncGenerator<SessionEvent, void, undefined> {
    for (let next = 0; ; ) {
      while (next < this.log.length) yield this.log[next++]!;
      if (AT_REST.has(this.state)) return;
      await this.news.promise;
    }
  }

  children(): Session[] {
    return [...this.kids];
  }

  // ---------- commands ----------

  send(message: string): void {
    if (this.parked) return this.parked.decide({ kind: 'said', text: message });
    this.steer(message);
  }

  /**
   * A message for the agent's next step that leaves a waiting question open. A parked agent reads it
   * once its question is answered; an orchestrator in a team wait wakes for it (steered()).
   */
  steer(message: string): void {
    if (!this.live) return this.startTurn(message);
    this.inbox.push(message);
    this.mail.resolve();
    this.mail = deferred();
  }

  cancel(): void {
    if (this.live) this.settle(this.live, { kind: 'stopped', by: 'you' });
  }

  approve(actionId: string): void {
    this.holderOf(actionId)?.parked?.decide({ kind: 'approved' });
  }

  reject(actionId: string, why?: string): void {
    this.holderOf(actionId)?.parked?.decide({ kind: 'rejected', ...(why ? { why } : {}) });
  }

  /** The person's words for one waiting action anywhere under this session: the answer to a question, or a no with a reason. */
  answer(actionId: string, text: string): void {
    this.holderOf(actionId)?.parked?.decide({ kind: 'said', text });
  }

  setOutcome(outcome: Outcome): void {
    this.outcome = outcome;
  }

  // ---------- the team ----------

  start(agent: Agent, name: string, task: string): Session {
    return agent.start(task, { parent: this, slug: name });
  }

  steered(signal: AbortSignal): Promise<void> {
    return this.inbox.length > 0 ? Promise.resolve() : untilAborted(this.mail.promise, signal);
  }

  /** A fresh live link to this agent's browser, for a hand-over to the person; null when it has none. */
  async liveLink(): Promise<string | null> {
    return (await this.browser?.liveLink?.().catch(() => null)) ?? null;
  }

  stuck(): StuckReport | undefined {
    return this.stuckReport;
  }

  async holdStuck(report: { what: string; tried: string; by: 'worker' | 'supervisor' }, signal: AbortSignal): Promise<boolean> {
    if (!this.above) return false;
    const held: StuckReport = { ...report, url: this.page?.url ?? '', n: ++this.stuckCount, at: this.now(), browser: this.browser ? 'open' : 'none' };
    this.stuckReport = held;
    this.emit({ type: 'stuck', session: this.id, report: held });
    const stopKeeping = this.keepAlive(() => void (held.browser = 'gone'));
    try {
      await this.telemetry.span({ kind: 'wait', name: 'stuck', attrs: { n: held.n, by: held.by } }, () => this.steered(signal));
      return true;
    } finally {
      stopKeeping();
      this.stuckReport = undefined;
    }
  }

  /** While the agent waits, a look now and then keeps its browser from Notte's idle limit; the first failed look means it has gone. Returns the stop. */
  private keepAlive(gone: () => void): () => void {
    let lost = false;
    const keep = setInterval(() => {
      const browser = this.browser;
      if (!browser || lost) return;
      browser.observe().then(
        (page) => void (this.browser === browser && (this.page = page)),
        () => {
          if (lost || this.browser !== browser) return;
          lost = true;
          gone();
        },
      );
    }, this.setup.deps.keepAliveMs ?? KEEPALIVE_MS);
    // The looks never keep the process alive by themselves.
    keep.unref();
    return () => clearInterval(keep);
  }

  /** The pointer's label, and whose request it is, so a Notte browser carries that person's vault. */
  private openOptions(): OpenOptions {
    return { label: this.path.slice(this.path.lastIndexOf('/') + 1), ...(this.chatId === undefined ? {} : { chatId: this.chatId }) };
  }

  /** A new browser in place of one that closed. */
  private async reopenBrowser(signal: AbortSignal): Promise<void> {
    await this.closeBrowser();
    if (!this.provider) return;
    this.browser = await this.provider.open(signal, this.openOptions());
    this.page = await untilAborted(this.browser.observe(), signal);
  }

  async look(): Promise<{ page: string; image?: unknown; html?: string }> {
    const browser = this.browser as PageSession | undefined;
    if (!browser) return { page: 'This agent has no browser open.' };
    const page = (await browser.observe()) as PageRead;
    const shot = await browser.act({ tool: 'screenshot' }).catch(() => undefined);
    const html = await browser.act({ tool: 'html' }).catch(() => undefined);
    return {
      page: renderPage(page),
      ...(shot?.ok && shot.data ? { image: shot.data } : {}),
      ...(html?.ok && html.data ? { html: (html.data as { html: string }).html } : {}),
    };
  }

  /** The one place the tree's rules live: a child's place in it, or the reason it gets none. */
  private admit(child: BrowsySession, name: string): string {
    const { team } = this.setup.spec;
    if (!team.on) throw new TeamRefusal(`${this.path} has no team: it cannot start agents.`);
    if (!this.live) throw new TeamRefusal(`${this.path} is not working, so it cannot start agents.`);
    if (LEVELS.indexOf(child.level) <= LEVELS.indexOf(this.level)) throw new TeamRefusal(`A ${this.level} cannot start a ${child.level}: an agent starts only levels below its own.`);
    const taken = new Set(this.kids.map((kid) => kid.path));
    const base = `${this.path}/${slugOf(name)}`;
    let path = base;
    for (let n = 2; taken.has(path); n++) path = `${base}-${n}`;
    this.kids.push(child);
    this.emit({ type: 'child', session: this.id, child: child.id, path });
    return path;
  }

  /** A place among the agents this session runs at once. With all places taken, the agent waits its turn. Rejects when `signal` aborts first. */
  private takePlace(signal: AbortSignal): Promise<void> {
    const { team } = this.setup.spec;
    if (this.places < (team.on ? team.atOnce : 0)) {
      this.places++;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason);
      const enter = (): void => {
        signal.removeEventListener('abort', leave);
        resolve();
      };
      const leave = (): void => {
        this.line.splice(this.line.indexOf(enter), 1);
        reject(signal.reason);
      };
      signal.addEventListener('abort', leave, { once: true });
      this.line.push(enter);
    });
  }

  /** Hands the place to the agent that has waited longest, or frees it. */
  private givePlace(): void {
    const next = this.line.shift();
    if (next) next();
    else this.places--;
  }

  private holderOf(actionId: string): BrowsySession | undefined {
    if (this.parked?.action.id === actionId) return this;
    for (const kid of this.kids) {
      const holder = kid.holderOf(actionId);
      if (holder) return holder;
    }
    return undefined;
  }

  // ---------- state ----------

  private emit(event: SessionEvent): void {
    this.log.push(event);
    this.news.resolve();
    this.news = deferred();
    this.above?.emit(event);
  }

  private setStatus(status: SessionStatus): void {
    if (this.state === status) return;
    this.state = status;
    this.emit({ type: 'status', session: this.id, status });
  }

  private append(item: Item): void {
    this.history.push(item);
    this.memory.append(item);
    this.live?.record.items.push(item);
    this.emit({ type: 'item', session: this.id, item });
  }

  /** An item from the loop. A turn that has ended takes no more, so a late tool or model reply changes nothing. */
  private add(turn: LiveTurn, item: Item): void {
    turn.abort.signal.throwIfAborted();
    this.append(item);
  }

  /** On every tool span: the session a watcher can send a note to, and the kind of job its agent does. */
  private who(): { session: SessionId; job: string } {
    return { session: this.id, job: this.setup.spec.name };
  }

  private warn(note: string): void {
    this.emit({ type: 'warning', session: this.id, note });
  }

  private startTurn(request: string): void {
    const turn: LiveTurn = {
      record: { n: this.past.length + 1, items: [], startedAt: this.now() },
      request,
      abort: new AbortController(),
      rest: this.past.length === 0 ? this.rest : deferred(),
      records: [],
      raised: [],
      strikes: 0,
      struck: false,
      outputs: new Map(),
    };
    this.rest = turn.rest;
    this.past.push(turn.record);
    this.live = turn;
    this.setStatus('working');
    this.append(userMessage(request, this.now()));
    const run = (): Promise<void> => this.runTurn(turn);
    const above = this.above;
    // An agent's task span sits under the agent that started it, however deep in that agent's work the start happened.
    this.queue = this.queue.then(() => (above ? this.telemetry.underAgent(above.id, run) : run()));
  }

  /**
   * Waits for the person. The session shows needs_you until they approve, reject or answer. Its browser
   * is kept alive meanwhile; one that closes anyway is said at once, and replaced after the decision.
   */
  private async park(turn: LiveTurn, asked: Omit<PendingAction, 'askedAt'>): Promise<Decision> {
    turn.abort.signal.throwIfAborted();
    const action: PendingAction = { ...asked, askedAt: this.now() };
    const decision = new Promise<Decision>((resolve) => {
      this.parked = {
        action,
        decide: (said) => {
          this.parked = undefined;
          this.rest = turn.rest = deferred();
          this.setStatus('working');
          resolve(said);
        },
      };
    });
    this.setStatus('needs_you');
    this.emit({ type: 'waiting', session: this.id, action });
    turn.rest.resolve({ kind: 'needs_you', question: action.question });
    let gone = false;
    const stopKeeping = this.keepAlive(() => {
      gone = true;
      this.emit({ type: 'browser_gone', session: this.id });
    });
    let said: Decision;
    try {
      said = await this.telemetry.span({ kind: 'wait', name: action.reason }, () => untilAborted(decision, turn.abort.signal));
    } finally {
      stopKeeping();
    }
    if (!gone) return said;
    await this.reopenBrowser(turn.abort.signal);
    return { ...said, browserGone: true };
  }

  /** Ends the turn. The first result stands, so a cancel and the loop's own end can both call it. */
  private settle(turn: LiveTurn, result: Ended): Ended {
    if (turn.result) return turn.result;
    turn.result = result;
    turn.abort.abort(new Error('The turn has ended.'));
    this.parked = undefined;
    if (turn.rest.done) this.rest = turn.rest = deferred();
    const answered = new Set(turn.record.items.flatMap((item) => (item.kind === 'tool_result' ? [item.callId] : [])));
    for (const item of [...turn.record.items]) {
      if (item.kind === 'tool_call' && !answered.has(item.id)) this.append({ kind: 'tool_result', callId: item.id, result: failure('cancelled', 'The turn ended before this ran.'), at: this.now() });
    }
    for (const kid of this.kids) kid.cancel();
    turn.record.endedAt = this.now();
    this.live = undefined;
    this.setStatus(result.kind);
    this.emit({ type: 'ended', session: this.id, result });
    return result;
  }

  // ---------- the loop ----------

  private async runTurn(turn: LiveTurn): Promise<void> {
    const { spec } = this.setup;
    const start = { kind: 'task' as const, name: this.path.slice(this.path.lastIndexOf('/') + 1), agent: this.path, taskId: this.id, attrs: { model: spec.model.name, path: this.path, job: spec.name, role: this.level } };
    // A turn that was cancelled while it waited holds no place, and ends below without doing anything.
    const placed = this.above ? await this.above.takePlace(turn.abort.signal).then(() => true, () => false) : false;
    try {
      await this.telemetry.span(start, async (span) => {
        span.set({ role: this.level });
        const result = this.settle(turn, await this.drive(turn).catch((error): Ended => ({ kind: 'failed', error: messageOf(error) })));
        await this.closeBrowser();
        await Promise.all(this.kids.map((kid) => kid.queue));
        span.set({ outcome: result.kind });
        span.payload({ input: { request: turn.request }, output: result });
        if (result.kind === 'failed') span.status('error', result.error);
        else if (result.kind === 'stopped') span.status('cancelled');
        turn.rest.resolve(result);
      });
    } finally {
      if (placed) this.above?.givePlace();
    }
  }

  private async drive(turn: LiveTurn): Promise<Ended> {
    const { signal } = turn.abort;
    signal.throwIfAborted();
    if (this.provider && !this.browser && this.setup.tools.some((tool) => tool.family === 'browser')) {
      this.browser = await this.provider.open(signal, this.openOptions());
      this.page = await untilAborted(this.browser.observe(), signal);
    }
    for (let n = 1, tries = 1; ; n++) {
      const step = await this.telemetry.span({ kind: 'turn', name: `turn ${n}`, attrs: { turn: n } }, () => this.step(turn));
      if (step.kind === 'stuck') {
        // A worker with a parent is held for its parent's instruction instead of ending; one without ends as before.
        const tried = turn.records.slice(-6).map((r) => `${r.tool}${r.ok ? '' : ' (failed)'}, ${r.effect}`).join('; ');
        if (await this.holdStuck({ what: 'The supervisor stopped me: my last steps changed nothing.', tried, by: 'supervisor' }, signal)) {
          turn.strikes = 0;
          continue;
        }
        return { kind: 'stopped', by: 'stuck' };
      }
      if (step.kind === 'acted') continue;
      // A message that came while the answer was written or checked is read before the turn may end.
      const feedback = this.inbox.length > 0 ? undefined : await this.revision(turn, step.answer, tries++);
      if (feedback !== undefined) this.add(turn, userMessage(`[Checker] ${feedback}`, this.now()));
      else if (this.inbox.length === 0) return this.done(step.answer);
    }
  }

  /** One model call and the tools it asked for. */
  private async step(turn: LiveTurn): Promise<Step> {
    const { spec, tools } = this.setup;
    const { signal } = turn.abort;
    for (const text of this.inbox.splice(0)) this.add(turn, userMessage(text, this.now()));
    await this.compact(signal);
    const spentOut = this.overBudget(turn);
    const view = this.memory.forModel(spec.model.contextTokens);
    const request = {
      instructions: spec.instructions,
      items: spentOut ? [...view, userMessage(OUT_OF_BUDGET, this.now())] : [...view],
      tools: spentOut ? [] : tools,
      ...(spec.output ? { output: spec.output } : {}),
      signal,
    };
    const reply = await untilAborted(spec.model.complete(request), signal);
    this.spent = plus(this.spent, reply.usage);
    const said = spentOut ? reply.items.filter((item) => item.kind !== 'tool_call') : reply.items;
    for (const item of said) this.add(turn, item);
    const calls = said.filter((item): item is ToolCallItem => item.kind === 'tool_call');
    if (calls.length === 0) return { kind: 'answer', answer: said.flatMap((item) => (item.kind === 'message' ? [item.text] : [])).join('\n') };
    const notes: string[] = [];
    turn.struck = false;
    for (const call of calls) {
      const result = await this.call(turn, call, notes);
      this.add(turn, { kind: 'tool_result', callId: call.id, result, at: this.now() });
    }
    for (const note of notes) this.add(turn, userMessage(`[Supervisor] ${note}`, this.now()));
    return turn.strikes >= STUCK_AFTER ? { kind: 'stuck' } : { kind: 'acted' };
  }

  /** One tool call, from the model's request to the result it reads, through any stop for the person. */
  private async call(turn: LiveTurn, call: ToolCallItem, notes: string[]): Promise<ToolResult> {
    turn.abort.signal.throwIfAborted();
    const tool = this.setup.tools.find((t) => t.name === call.name);
    if (!tool) return this.refuse(turn, call, 'error', failure('no_such_tool', `There is no tool named "${call.name}".`), notes);
    const check = tool.check(call.args, { level: this.level });
    if (!check.ok) return this.refuse(turn, call, 'blocked', failure('refused', check.message), notes);
    let approved: string | undefined;
    if (tool.needsYes) {
      const action = { id: `${this.id}:${++this.asked}`, tool: tool.name, args: call.args, reason: 'needs_yes' as const, question: `May I use ${tool.name} with ${JSON.stringify(call.args)}?` };
      const answer = answerTo(action, await this.park(turn, action));
      if (answer) return answer;
      approved = action.id;
    }
    for (;;) {
      const result = await this.run(turn, tool, call, approved, notes);
      if (result.kind !== 'needs_you') return result;
      const action = { id: result.actionId, tool: tool.name, args: call.args, reason: result.reason, question: result.question };
      const answer = answerTo(action, await this.park(turn, action));
      if (answer) return answer;
      approved = action.id;
    }
  }

  /** A call that never reached a tool: not a tool, or refused by the tool's own check. */
  private async refuse(turn: LiveTurn, call: ToolCallItem, status: 'error' | 'blocked', result: Failure, notes: string[]): Promise<ToolResult> {
    const at = this.now();
    this.telemetry.record({ kind: 'tool', name: call.name, startedAt: at, endedAt: at, status, error: result.message, attrs: { ...this.who(), callId: call.id } });
    const record: StepRecord = { i: turn.records.length + 1, tool: call.name, sig: sigOf(call.name, call.args), ok: false, mutating: true, effect: 'none', fpAfter: '', urlAfter: this.page?.url ?? '', errorClass: result.errorClass };
    await this.judge(turn, record, call, undefined, notes);
    return result;
  }

  private async run(turn: LiveTurn, tool: Tool, call: ToolCallItem, approved: string | undefined, notes: string[]): Promise<ToolResult> {
    const { signal } = turn.abort;
    const before = this.page;
    // A recipe drives the browser too, so the page is read after it as after any browser tool.
    const browser = tool.family === 'browser' || tool.family === 'recipe' ? this.browser : undefined;
    // A browser tool runs in the worker's browser: its span says which one, for CATScan's lanes.
    const where = browser ? browserWhere(this.provider?.name ?? '', browser.sessionId) : undefined;
    const ran = await this.telemetry.span({ kind: 'tool', name: tool.name, site: siteOf(before?.url), attrs: { ...this.who(), callId: call.id, ...(where ? { where } : {}) } }, async (span): Promise<{ result: ToolResult; record?: StepRecord; after?: Observation }> => {
      const ctx: TeamContext = { session: this.id, path: this.path, level: this.level, signal, team: this, ...(this.browser ? { browser: this.browser } : {}), ...(this.computer ? { computer: this.computer } : {}), ...(this.tellPerson ? { tellPerson: this.tellPerson } : {}), ...(this.chatId === undefined ? {} : { chatId: this.chatId }), ...(approved ? { approved } : {}) };
      const result = await untilAborted(tool.run(call.args, ctx), signal).catch((error): ToolResult => {
        signal.throwIfAborted();
        return failure('tool_failed', messageOf(error));
      });
      span.payload({ input: call.args, output: result });
      if (result.kind === 'needs_you') {
        span.status('blocked', result.question);
        return { result };
      }
      const after = browser ? (this.page = await untilAborted(browser.observe(), signal)) : undefined;
      const sig = sigOf(tool.name, call.args);
      const output = JSON.stringify(result);
      // With a page to look at, the page says what the call did; without one, a repeat with the same result did nothing.
      const effect = before && after ? effectOf(before, after) : turn.outputs.get(sig) === output ? 'none' : 'changed';
      turn.outputs.set(sig, output);
      const record: StepRecord = {
        i: turn.records.length + 1,
        tool: tool.name,
        sig,
        ok: result.kind !== 'error',
        mutating: true,
        effect,
        fpAfter: after?.fp ?? output,
        urlAfter: this.page?.url ?? '',
        ...(result.kind === 'error' ? { errorClass: result.errorClass } : {}),
      };
      span.update({ site: siteOf(this.page?.url) });
      const label = labelOf(result);
      span.set({ step: record.i, effect, ok: record.ok, sig, ...(label ? { label } : {}), ...(result.kind === 'error' ? { errorClass: result.errorClass } : {}) });
      if (result.kind === 'error') span.status('error', `${result.errorClass}: ${result.message}`);
      return { result, record, ...(after ? { after } : {}) };
    });
    if (ran.record) await this.judge(turn, ran.record, call, ran.after, notes);
    return ran.result;
  }

  /** Shows the detectors one more step. What they find warns the watcher, goes to the model as a note, and counts toward stuck. */
  private async judge(turn: LiveTurn, record: StepRecord, call: ToolCallItem, page: Observation | undefined, notes: string[]): Promise<void> {
    turn.records.push(record);
    const recent = turn.raised.filter((r) => r.i > record.i - COOLDOWN_ACTIONS).map((r) => r.anomaly);
    const blocked = page ? pageAnomaly(page) : undefined;
    const found = [...detect(turn.records, { recent }), ...(blocked && !recent.some((a) => a.type === 'blocked') ? [blocked] : [])];
    if (found.some((anomaly) => STUCK.has(anomaly.type))) {
      if (!turn.struck) turn.strikes++;
      turn.struck = true;
    } else if (recent.length === 0 && record.ok && PROGRESS.has(record.effect)) turn.strikes = 0;
    for (const anomaly of found) {
      const remedy = remedyFor(anomaly, { logIn: this.setup.tools.some((tool) => tool.name === LOG_IN_TOOL) });
      const at = this.now();
      turn.raised.push({ i: record.i, anomaly });
      this.telemetry.record({ kind: 'anomaly', name: anomaly.type, startedAt: at, endedAt: at, site: siteOf(this.page?.url), attrs: { severity: anomaly.severity, remedy: remedy.kind, step: record.i, evidence: anomaly.evidence } });
      this.warn(remedy.message);
      if (remedy.kind !== 'ask_user') {
        notes.push(remedy.message);
        continue;
      }
      const said = await this.park(turn, { id: `${this.id}:${++this.asked}`, tool: call.name, args: call.args, reason: 'question', question: remedy.message });
      notes.push(`${remedy.message} ${said.kind === 'said' ? `The person replied: ${said.text}` : said.kind === 'approved' ? 'The person said to go on.' : `The person said no${said.why ? `: ${said.why}` : ''}.`}${said.browserGone ? ` ${BROWSER_CLOSED}` : ''}`);
      if (this.browser) this.page = await untilAborted(this.browser.observe(), turn.abort.signal);
    }
  }

  /** The checker's feedback when the answer needs another try, or undefined when the answer stands. */
  private async revision(turn: LiveTurn, answer: string, tries: number): Promise<string | undefined> {
    const outcome = this.outcome;
    if (!outcome) return undefined;
    const { signal } = turn.abort;
    // The checker sees the request, the answer, the page read now and what search returned: never the agent's other items.
    const page = this.browser ? await untilAborted(this.browser.observe(), signal) : undefined;
    const searches = searchEvidence(turn.record.items);
    const verdict = await untilAborted(outcome.evaluate({ request: turn.request, answer, ...(page ? { page } : {}), ...(searches ? { searches } : {}) }), signal).catch((error) => {
      signal.throwIfAborted();
      this.warn(`The checker failed (${messageOf(error)}), so the answer goes out unchecked.`);
      return undefined;
    });
    if (!verdict) return undefined;
    this.emit({ type: 'verdict', session: this.id, verdict, try: tries });
    if (verdict.verdict === 'pass') return undefined;
    if (tries >= Math.min(Math.max(outcome.maxTries, 1), MAX_TRIES)) {
      this.warn(`The checker still asked for changes after ${tries} ${tries === 1 ? 'try' : 'tries'}: ${verdict.feedback}`);
      return undefined;
    }
    return verdict.feedback;
  }

  private done(answer: string): Ended {
    if (!this.setup.spec.output) return { kind: 'done', answer };
    try {
      return { kind: 'done', answer, data: JSON.parse(answer) };
    } catch {
      return { kind: 'done', answer };
    }
  }

  private overBudget(turn: LiveTurn): boolean {
    const { budget } = this.setup.spec;
    if (!budget) return false;
    const used = { usage: this.usage(), steps: turn.records.length, ms: this.now() - turn.record.startedAt };
    return (Object.keys(SPENT) as (keyof Budget)[]).some((part) => {
      const limit = budget[part];
      return limit !== undefined && SPENT[part](used) >= limit;
    });
  }

  private async compact(signal: AbortSignal): Promise<void> {
    const { model } = this.setup.spec;
    if (sizeOf(this.memory.items()) < Math.max(model.contextTokens * COMPACT_AT, this.compactFloor)) return;
    await untilAborted(this.memory.compact(model), signal);
    // When compacting could not get under the line, wait for a tenth more before trying again.
    this.compactFloor = sizeOf(this.memory.items()) * 1.1;
  }

  private async closeBrowser(): Promise<void> {
    const browser = this.browser;
    this.browser = undefined;
    this.page = undefined;
    await browser?.close().catch(() => undefined);
  }
}
