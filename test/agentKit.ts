// Scripted parts for the Agent and Session tests: a Model that plays a script, tools that do what a test
// says, and a browser whose page a test sets. Nothing here costs money or opens a real browser.
import type { Action, AgentSpec, BrowserProvider, CompleteReply, CompleteRequest, Item, Model, ModelChoice, ModelRouter, Observation, Tool, ToolContext, ToolResult } from '../src/contracts.ts';
import { LEVELS } from '../src/contracts.ts';
import { ChatModel } from '../src/models/chatModel.ts';
import { endpointOf } from '../src/models/router.ts';

export const usage = { input: 100, output: 10, cached: 0, costUsd: 0.01, ms: 5 };
let callId = 0;
export const say = (text: string): CompleteReply => ({ items: [{ kind: 'message', role: 'assistant', text, at: 0 }], usage, stop: 'end' });
export const call = (name: string, args: Record<string, unknown> = {}): CompleteReply => calls([name, args]);
export const calls = (...wanted: [string, Record<string, unknown>][]): CompleteReply => ({
  items: wanted.map(([name, args]): Item => ({ kind: 'tool_call', id: `c${++callId}`, name, args, at: 0 })),
  usage,
  stop: 'tool',
});

type Play = (req: CompleteRequest) => CompleteReply | Promise<CompleteReply>;
export type ScriptedModel = Model & { requests: CompleteRequest[] };

/** A model that plays `script` in order and remembers every request as it was when sent. */
export function scripted(script: Play[], over: Partial<Model> = {}): ScriptedModel {
  const requests: CompleteRequest[] = [];
  return {
    name: 'scripted',
    kind: 'chat',
    contextTokens: 200_000,
    price: { input: 1, output: 1 },
    supports: { steering: false, answerLaterTools: false, ownBrowserTools: false },
    requests,
    async complete(req) {
      requests.push({ ...req, items: [...req.items] });
      const play = script[requests.length - 1];
      if (!play) throw new Error(`the script has no turn ${requests.length}`);
      return play(req);
    },
    present: (tools) => tools.map((tool) => tool.name),
    compact: async (items) => items,
    ...over,
  };
}

/** One model for several sessions: each plays the script named by its first message, the task it was started on. */
export function scriptedBy(scripts: Record<string, Play[]>): Model & { requests: Record<string, CompleteRequest[]> } {
  const requests: Record<string, CompleteRequest[]> = {};
  return {
    ...scripted([]),
    requests,
    async complete(req) {
      const task = userTexts(req)[0] ?? '';
      const seen = (requests[task] ??= []);
      seen.push({ ...req, items: [...req.items] });
      const play = scripts[task]?.[seen.length - 1];
      if (!play) throw new Error(`"${task}" has no turn ${seen.length}`);
      return play(req);
    },
  };
}

/** The user messages of a request, in order. */
export const userTexts = (req: CompleteRequest): string[] => req.items.flatMap((item) => (item.kind === 'message' && item.role === 'user' ? [item.text] : []));
/** The tool results of a request, in order. */
export const results = (req: CompleteRequest | { items: Item[] }): ToolResult[] => req.items.flatMap((item) => (item.kind === 'tool_result' ? [item.result] : []));
export const outputs = (req: CompleteRequest): string[] => results(req).map((r) => (r.kind === 'ok' ? r.output : r.kind === 'error' ? `${r.errorClass}: ${r.message}` : r.kind === 'later' ? `later ${r.handle}` : `needs_you ${r.question}`));

export type FakeTool = Tool & { ran: { args: Record<string, unknown>; ctx: ToolContext }[] };

/** A tool that records each run and answers with what `run` returns ("ok" when there is none). */
export function tool(name: string, run?: (args: Record<string, unknown>, ctx: ToolContext) => ToolResult | Promise<ToolResult>, over: Partial<Tool> = {}): FakeTool {
  const ran: FakeTool['ran'] = [];
  return {
    name,
    description: name,
    inputs: { type: 'object', properties: {} },
    family: 'reading',
    levels: LEVELS,
    scope: { kind: 'everywhere' },
    needsYes: false,
    answersLater: false,
    check: () => ({ ok: true }),
    ran,
    async run(args, ctx) {
      ran.push({ args, ctx });
      return (await run?.(args, ctx)) ?? { kind: 'ok', output: 'ok' };
    },
    ...over,
  };
}

/** A browser tool for a fake browser: one action on the session's browser, answered in one line. Any level may hold it. */
export const pageTool = (name: Action['tool'], toAction: (args: Record<string, unknown>) => Action): FakeTool =>
  tool(
    name,
    async (args, ctx) => {
      if (!ctx.browser) return { kind: 'error', errorClass: 'no_browser', message: 'This agent has no browser.' };
      const result = await ctx.browser.act(toAction(args));
      return result.ok ? { kind: 'ok', output: `${name}: ok.` } : { kind: 'error', errorClass: result.errorClass, message: result.message };
    },
    { family: 'browser' },
  );
export const navigateTool = (): FakeTool => pageTool('navigate', (args) => ({ tool: 'navigate', url: String(args.url) }));
export const clickTool = (): FakeTool => pageTool('click', (args) => ({ tool: 'click', ref: String(args.ref) }));

/** A Model on one endpoint of `router`, as the service builds it: its calls go through the router and whatever wraps it. */
export const chatOn = (router: Pick<ModelRouter, 'complete' | 'endpoints'>, choice: ModelChoice): Model => new ChatModel({ endpoint: endpointOf(router, choice.endpoint), model: choice.model });

export const spec = (over: Partial<AgentSpec> & Pick<AgentSpec, 'model'>): AgentSpec => ({ name: 'worker', level: 'worker', instructions: 'Do the task.', tools: [], team: { on: false }, ...over });

export type Gate = { promise: Promise<void>; open(): void };
export function gate(): Gate {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => (open = resolve));
  return { promise, open };
}

type Page = Pick<Observation, 'url' | 'title' | 'text'> & Partial<Pick<Observation, 'elements'>>;
export const shop: Page = { url: 'https://shop.test/', title: 'Shop', text: 'Welcome' };

/** A browser whose page is whatever the test last set. */
export function fakeBrowser(start: Page = shop) {
  const state = { opened: 0, closed: 0, observed: 0, labels: [] as (string | undefined)[], page: start };
  const provider: BrowserProvider = {
    name: 'fake',
    async open(_signal, opts) {
      state.opened++;
      state.labels.push(opts?.label);
      return {
        async observe() {
          state.observed++;
          return { elements: [], ...state.page, fp: JSON.stringify(state.page), tabCount: 1, scrollY: 0 };
        },
        async act() {
          return { ok: true };
        },
        async close() {
          state.closed++;
        },
      };
    },
  };
  return { provider, state };
}
