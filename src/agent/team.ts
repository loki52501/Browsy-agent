// The team tool: how the agent tree grows. An orchestrator or subordinate starts an agent on a task,
// messages it, waits for it, interrupts it and lists its team. A worker never gets it.
import type { Agent, ComputerScript, Session, SessionStatus, StuckReport, Tool, ToolContext, ToolResult } from '../contracts.ts';

/** The session a team tool runs in, as the team tools see it. */
export interface TeamHost {
  readonly path: string;
  /** Starts `agent` on `task` as this session's child. Throws TeamRefusal when the tree does not allow it. */
  start(agent: Agent, name: string, task: string): Session;
  children(): Session[];
  /** Resolves when a message for this session is waiting to be read. Rejects when `signal` aborts. */
  steered(signal: AbortSignal): Promise<void>;
  /**
   * Holds this session as stuck until its parent sends a message, its browser kept open. Resolves
   * false at once for a session with no parent.
   */
  holdStuck(report: { what: string; tried: string; by: 'worker' | 'supervisor' }, signal: AbortSignal): Promise<boolean>;
}

/** What a session hands its tools: the contract's context, and the session's team for the team tools. */
export type TeamContext = ToolContext & { team: TeamHost };

/** Why the tree refused a new agent: no team, or a level that is not below the parent's. */
export class TeamRefusal extends Error {}

const failure = (errorClass: string, message: string): ToolResult => ({ kind: 'error', errorClass, message });
const hostOf = (ctx: ToolContext): TeamHost | undefined => ('team' in ctx ? (ctx as TeamContext).team : undefined);
const NO_HOST = failure('no_session', 'This tool only works inside an agent session.');

/** Starts `agent` under the calling session and answers at once with its path, the handle to wait on. */
export function startUnder(ctx: ToolContext, agent: Agent, name: string, task: string): ToolResult {
  const host = hostOf(ctx);
  if (!host) return NO_HOST;
  try {
    return { kind: 'later', handle: host.start(agent, name, task).path };
  } catch (error) {
    if (error instanceof TeamRefusal) return failure('refused', error.message);
    throw error;
  }
}

type TeamCall =
  | { action: 'start'; agent: string; name: string; task: string }
  | { action: 'message'; name: string; text: string }
  | { action: 'wait'; names: string[]; until: 'all' | 'any' }
  | { action: 'interrupt'; name: string }
  | { action: 'investigate'; name: string; script?: ComputerScript }
  | { action: 'list' };

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/** The call the arguments ask for, or what is wrong with them. */
function parse(args: Record<string, unknown>): TeamCall | string {
  const name = text(args.name);
  switch (args.action) {
    case 'start': {
      const [agent, task] = [text(args.agent), text(args.task)];
      if (!agent || !task) return 'start needs agent (which agent to start) and task (what it should do).';
      return { action: 'start', agent, name: name || agent, task };
    }
    case 'message': {
      const message = text(args.text);
      return name && message ? { action: 'message', name, text: message } : 'message needs name (which agent) and text.';
    }
    case 'wait': {
      const names = Array.isArray(args.names) ? args.names.map(text).filter(Boolean) : [];
      return { action: 'wait', names, until: args.until === 'any' ? 'any' : 'all' };
    }
    case 'interrupt':
      return name ? { action: 'interrupt', name } : 'interrupt needs name (which agent).';
    case 'investigate': {
      if (!name) return 'investigate needs name (which agent).';
      const script = text(args.script);
      const language = text(args.language) || 'python';
      if (script && !['python', 'node', 'sh'].includes(language)) return 'investigate: language must be python, node or sh.';
      return { action: 'investigate', name, ...(script ? { script: { language: language as ComputerScript['language'], script } } : {}) };
    }
    case 'list':
      return { action: 'list' };
    default:
      return 'action must be one of start, message, wait, interrupt, investigate, list.';
  }
}

const AT_REST: ReadonlySet<SessionStatus> = new Set(['idle', 'done', 'failed', 'stopped']);

/** Resolves when the session has ended its turn for good: a session waiting for the person is still running. */
async function ended(session: Session): Promise<void> {
  if (AT_REST.has(session.status())) return;
  for await (const _ of session.events()) void _;
}

/** Resolves when the session is held as stuck (now, or when it next reports), so a wait on it ends. */
async function stuckNow(session: Session): Promise<void> {
  if (session.stuck?.()) return;
  for await (const event of session.events()) if (event.type === 'stuck' && event.session === session.id && session.stuck?.()) return;
  await new Promise<never>(() => undefined);
}

/** The next rung for a stuck worker: an instruction, then a fresh worker, then the person. */
const rung = (report: StuckReport, retry: boolean): string =>
  retry
    ? 'It is the fresh worker started after another was stuck: ask the person with ask_user, saying what was tried.'
    : report.n >= 2
      ? 'It was stuck again after your instruction: start a fresh worker with the instruction in its task (this one is stopped then).'
      : 'Investigate it, then message it one precise instruction.';

/** One line about a team member: where it is, and what it answered if it has. */
async function report(session: Session): Promise<string> {
  const status = session.status();
  const head = `${session.path} [${status}]`;
  const stuck = session.stuck?.();
  if (stuck) {
    const browser = stuck.browser === 'gone' ? ' Its browser has gone: Notte closed it, so a message cannot be acted on in that page.' : '';
    return `${head} STUCK (report ${stuck.n}, ${stuck.by === 'worker' ? 'it said so' : 'the supervisor found it'}) at ${stuck.url || 'no page'}: ${stuck.what} Tried: ${stuck.tried || 'not said'}.${browser}`;
  }
  if (status === 'needs_you') return `${head} waiting for the person: ${session.waiting()[0]?.question ?? ''}`;
  if (status === 'idle' || status === 'working') return head;
  const result = await session.result();
  if (result.kind === 'done') return `${head} ${result.answer}`;
  if (result.kind === 'failed') return `${head} ${result.error}`;
  return result.kind === 'stopped' && result.by === 'stuck' ? `${head} it was stuck and was stopped` : head;
}

const reports = async (sessions: Session[]): Promise<string> => (await Promise.all(sessions.map(report))).join('\n');

/**
 * The worker's way to say it is stuck: it is held, its browser kept open, until the agent that
 * started it sends a message, which it reads next.
 */
export function stuckTool(): Tool {
  return {
    name: 'stuck',
    description: 'Say you are stuck: what you need the page to do, and what you tried. You wait, with your browser kept open, for an instruction from the agent that started you; it comes as your next message.',
    inputs: {
      type: 'object',
      properties: { what: { type: 'string', description: 'What the task needs that the page will not do.' }, tried: { type: 'string', description: 'What you tried, in a few words.' } },
      required: ['what', 'tried'],
    },
    family: 'you',
    levels: ['worker'],
    scope: { kind: 'everywhere' },
    needsYes: false,
    answersLater: false,
    check: (args) => (text(args.what) && text(args.tried) ? { ok: true } : { ok: false, message: 'stuck needs what and tried.' }),
    async run(args, ctx) {
      const host = hostOf(ctx);
      if (!host) return NO_HOST;
      const held = await host.holdStuck({ what: text(args.what), tried: text(args.tried), by: 'worker' }, ctx.signal);
      return held
        ? { kind: 'ok', output: 'stuck: the agent that started you has answered; its instruction is your next message.' }
        : failure('no_parent', 'Nobody started you, so nobody can be told. Finish with what you have and say where you stopped.');
    },
  };
}

/** Per team host: the workers started fresh after another was stuck, by path. */
const retriesOf = new WeakMap<TeamHost, Set<string>>();

export function teamTool(members: Agent[], fresh: Agent[] = []): Tool {
  const roster = members.map((m) => `${m.spec.name} (${m.spec.level})`).join(', ');
  const find = (host: TeamHost, name: string): Session | undefined => host.children().find((c) => c.path === name || c.path.endsWith(`/${name}`));
  const missing = (host: TeamHost, name: string): ToolResult =>
    failure('no_such_agent', `No agent named "${name}" in your team. Your team: ${host.children().map((c) => c.path).join(', ') || 'nobody yet'}.`);

  async function act(call: TeamCall, host: TeamHost, ctx: ToolContext): Promise<ToolResult> {
    switch (call.action) {
      case 'start': {
        const agent = members.find((m) => m.spec.name === call.agent);
        if (!agent) return failure('no_such_agent', `There is no agent "${call.agent}" to start. You can start: ${roster || 'none'}.`);
        const retries = retriesOf.get(host) ?? new Set<string>();
        retriesOf.set(host, retries);
        const stuckRetry = host.children().find((c) => c.stuck?.() && retries.has(c.path));
        if (stuckRetry) return failure('ask_the_person', `${stuckRetry.path} was the fresh worker after another was stuck, and it is stuck too. Ask the person with ask_user instead of starting another.`);
        // Stuck again after an instruction: this start is the fresh worker, and the stuck one is stopped.
        const replaced = host.children().filter((c) => (c.stuck?.()?.n ?? 0) >= 2);
        const chosen = replaced.length > 0 ? (fresh.find((f) => f.spec.name === agent.spec.name) ?? agent) : agent;
        const started = startUnder(ctx, chosen, call.name, call.task);
        if (started.kind === 'later' && replaced.length > 0) {
          retries.add(started.handle);
          for (const old of replaced) old.cancel();
        }
        return started;
      }
      case 'message': {
        const child = find(host, call.name);
        if (!child) return missing(host, call.name);
        const report = child.stuck?.();
        if (report && retriesOf.get(host)?.has(child.path)) return failure('ask_the_person', `${child.path} is the fresh worker after another was stuck, and it is stuck too. ${rung(report, true)}`);
        if (report && report.n >= 2) return failure('fresh_worker', `${child.path} was stuck again after your instruction. ${rung(report, false)}`);
        const working = !AT_REST.has(child.status());
        child.send(call.text);
        return { kind: 'ok', output: working ? `${child.path} gets the message at its next step.` : `${child.path} had ended its turn and starts a new one with the message.` };
      }
      case 'wait': {
        const awaited = call.names.length > 0 ? [] : host.children();
        for (const name of call.names) {
          const child = find(host, name);
          if (!child) return missing(host, name);
          awaited.push(child);
        }
        if (awaited.length === 0) return failure('nobody', 'You have started no agent to wait for.');
        // A worker held as stuck ends the wait too: it waits for you.
        const finished = awaited.map((child) => Promise.race([ended(child), stuckNow(child)]));
        const steered = await Promise.race([(call.until === 'any' ? Promise.race(finished) : Promise.all(finished)).then(() => false), host.steered(ctx.signal).then(() => true)]);
        const advice = awaited.flatMap((child) => {
          const report = child.stuck?.();
          return report ? [`${child.path}: ${rung(report, retriesOf.get(host)?.has(child.path) ?? false)}`] : [];
        });
        return { kind: 'ok', output: `${steered ? 'A new message for you arrived, so the wait ended early.\n' : ''}${await reports(awaited)}${advice.length > 0 ? `\n${advice.join('\n')}` : ''}` };
      }
      case 'investigate': {
        const child = find(host, call.name);
        if (!child) return missing(host, call.name);
        if (!child.look) return failure('cannot_look', `${child.path} cannot be looked at.`);
        // Only looks: the page as the worker reads it, a screenshot, and a script on its HTML. Nothing on its page changes.
        const seen = await child.look();
        let script = '';
        if (call.script) {
          if (!ctx.computer || !seen.html) script = `\nScript: not run (${!ctx.computer ? 'there is no computer' : 'the page gave no HTML'}).`;
          else {
            try {
              const computer = await ctx.computer.get();
              const file = `${computer.folder(ctx.session)}/pages/${child.path.slice(child.path.lastIndexOf('/') + 1).replace(/[^A-Za-z0-9_-]/g, '_')}.html`;
              await computer.putFile(file, seen.html);
              const ran = await computer.run(ctx.session, { ...call.script, script: `# The worker's page is ${file.slice(file.indexOf('/pages/') + 1)}\n${call.script.script}` });
              script = `\nScript (exit ${ran.exitCode}): ${(ran.exitCode === 0 ? ran.stdout : ran.stderr).trim().slice(0, 4000)}`;
            } catch (error) {
              script = `\nScript: the computer cannot be used now: ${error instanceof Error ? error.message : String(error)}`;
            }
          }
        }
        const report = await reports([child]);
        return { kind: 'ok', output: `${report}\n${seen.page}${script}`, ...(seen.image ? { data: { images: [seen.image] } } : {}) };
      }
      case 'interrupt': {
        const child = find(host, call.name);
        if (!child) return missing(host, call.name);
        child.cancel();
        return { kind: 'ok', output: `${child.path} was told to stop.` };
      }
      case 'list':
        return { kind: 'ok', output: (await reports(host.children())) || 'Your team is empty.' };
    }
  }

  return {
    name: 'team',
    description: [
      'Your team of agents. Each works on its own and answers later.',
      `start: put an agent on a task; it returns at once with the agent's path. You can start: ${roster || 'none'}. Give each a short name that says what it does. Start as many as the work needs: when more are started than can run side by side, the rest begin as the first ones finish.`,
      'wait: wait for agents to finish and read their answers (all of your team unless you give names; until "any" returns at the first to finish).',
      'message: send an agent more instructions. interrupt: stop an agent. list: see your team.',
      'investigate: look at a stuck worker without touching its page: its page as it reads it, a screenshot, and, with script, a script run on its page saved as pages/<its name>.html in your folder (it prints JSON).',
    ].join('\n'),
    inputs: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['start', 'message', 'wait', 'interrupt', 'investigate', 'list'] },
        agent: { type: 'string', description: 'start: which agent to start.', ...(members.length > 0 ? { enum: members.map((m) => m.spec.name) } : {}) },
        name: { type: 'string', description: 'start: a short name for the new agent, such as seats-3pm. message, interrupt: the agent, by name or path.' },
        task: { type: 'string', description: 'start: what the agent should do, worded to stand alone.' },
        text: { type: 'string', description: 'message: what to tell the agent.' },
        names: { type: 'array', items: { type: 'string' }, description: 'wait: the agents to wait for. Leave out for all.' },
        until: { type: 'string', enum: ['all', 'any'], description: 'wait: return when all have finished (default) or at the first.' },
        script: { type: 'string', description: 'investigate: a short script to run on the worker\'s saved page, printing JSON.' },
        language: { type: 'string', enum: ['python', 'node', 'sh'], description: 'investigate: the script\'s language. Default python.' },
      },
      required: ['action'],
    },
    family: 'team',
    levels: ['orchestrator', 'subordinate'],
    scope: { kind: 'everywhere' },
    needsYes: false,
    answersLater: true,
    check(args) {
      const call = parse(args);
      return typeof call === 'string' ? { ok: false, message: call } : { ok: true };
    },
    async run(args, ctx) {
      const call = parse(args);
      if (typeof call === 'string') return failure('bad_arguments', call);
      const host = hostOf(ctx);
      if (!host) return NO_HOST;
      return act(call, host, ctx);
    },
  };
}
