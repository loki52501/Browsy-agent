// The Agent: a name, instructions, a model and tools. Orchestrator, subordinate and worker are this one
// class; a level is a different set of tools. start() gives a Session, which replaces the runTask function.
import { LEVELS } from '../contracts.ts';
import type { Agent, AgentSpec, StartOptions, Tool } from '../contracts.ts';
import { BrowsySession, type AgentDeps, type SessionSetup } from './session.ts';
import { startUnder, teamTool } from './team.ts';

export type { AgentDeps } from './session.ts';

/** A tool that hands over one of the agent's skills by name, so its instructions stay short until needed. */
function skillTool(skills: Record<string, string>): Tool {
  const names = Object.keys(skills);
  const has = (name: unknown): name is string => typeof name === 'string' && Object.hasOwn(skills, name);
  return {
    name: 'load_skill',
    description: `Read the instructions for a kind of work before you do it. Skills: ${names.join(', ')}.`,
    inputs: { type: 'object', properties: { name: { type: 'string', enum: names } }, required: ['name'] },
    family: 'reading',
    levels: LEVELS,
    scope: { kind: 'everywhere' },
    needsYes: false,
    answersLater: false,
    check: (args) => (has(args.name) ? { ok: true } : { ok: false, message: `There is no skill "${String(args.name)}". Skills: ${names.join(', ')}.` }),
    run: async (args) => ({ kind: 'ok', output: has(args.name) ? (skills[args.name] ?? '') : '' }),
  };
}

export class BrowsyAgent implements Agent {
  readonly spec: AgentSpec;
  private readonly setup: SessionSetup;

  constructor(spec: AgentSpec, deps: AgentDeps = {}) {
    this.spec = spec;
    const { level } = spec;
    const worker = level === 'worker';
    const offered = [...spec.tools, ...(spec.skills ? [skillTool(spec.skills)] : []), ...(spec.team.on && !worker ? [teamTool(deps.members ?? [])] : [])];
    // A worker never gets a team tool, whatever levels the tool claims.
    const allowed = offered.filter((tool) => tool.levels.includes(level) && !(worker && tool.family === 'team'));
    const tools = allowed.filter((tool, index) => allowed.findIndex((other) => other.name === tool.name) === index);
    this.setup = { spec, tools, deps };
  }

  start(input: string, opts: StartOptions = {}): BrowsySession {
    return new BrowsySession(this.setup, input, opts);
  }

  asTool(): Tool {
    const { name, level } = this.spec;
    return {
      name: `start_${name.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`,
      description: `Start the ${name} agent (${level}) on a task. It works on its own and answers later: wait for it with the team tool.`,
      inputs: {
        type: 'object',
        properties: { task: { type: 'string', description: 'What the agent should do, worded to stand alone.' }, name: { type: 'string', description: 'A short name for it, such as seats-3pm.' } },
        required: ['task'],
      },
      family: 'team',
      levels: LEVELS.slice(0, LEVELS.indexOf(level)),
      scope: { kind: 'everywhere' },
      needsYes: false,
      answersLater: true,
      check: (args) => (typeof args.task === 'string' && args.task.trim() !== '' ? { ok: true } : { ok: false, message: 'task is needed: what the agent should do.' }),
      run: async (args, ctx) => startUnder(ctx, this, typeof args.name === 'string' && args.name.trim() !== '' ? args.name : name, String(args.task)),
    };
  }
}
