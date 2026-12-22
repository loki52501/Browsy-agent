// ClaudeModel: the Messages API, with Browsy's browser tools presented as Claude's own browser toolset and
// every other tool as a plain tool. Request and reply shapes follow these pages, read 2026-12-21:
//   https://platform.claude.com/docs/en/api/messages/create.md
//   https://platform.claude.com/docs/en/agents-and-tools/tool-use/browser-use-tool.md
//   https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-reference.md   (client toolsets)
//   https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls.md
//   https://platform.claude.com/docs/en/build-with-claude/structured-outputs.md
//   https://platform.claude.com/docs/en/build-with-claude/thinking.md
//   https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks.md
//   https://platform.claude.com/docs/en/about-claude/pricing.md
//   https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool   (read 2026-12-22)
// Tested against a fake server only: no request from this file has reached the real API yet.
//
// A thinking block is valid only while the instructions, the tools and every message before it are
// unchanged. So each reply's content is kept whole and sent back as it came, and compact() removes thinking
// from the replies it keeps, because the summary in front of them is a different conversation. A session
// that changes its instructions or tools midway, or trims items some other way, can be refused with a 400
// unless the model was created with `changedHistory: 'drop_thinking'`.
import type { CompleteReply, CompleteRequest, Item, Model, ModelSupports, Tool, Usage } from '../contracts.ts';
import type { MemberRule, ToolPlan } from './claudeBrowser.ts';
import { BROWSER_RULES, planTools, toolResultBlock } from './claudeBrowser.ts';
import { isRecord, postJson } from './http.ts';
import type { Price } from './items.ts';
import { compactItems, countOf, mapSealed, NOT_RUN, resultText, sealReply, shortenOld, toTurns, usageOf } from './items.ts';
import { livePrice } from './prices.ts';

export type ClaudeModelOptions = {
  apiKey: string;
  model: string;
  baseUrl?: string;
  contextTokens?: number;
  /** USD per million tokens, or where to read it at each call. Needed for a model that is not in the price list. */
  price?: Price | (() => Price);
  name?: string;
  /** The API requires an output limit on every request. A much larger one needs a streamed request, which this class does not make. */
  maxOutputTokens?: number;
  /** Which Browsy tool carries out each member of Claude's browser toolset. Defaults to BROWSER_RULES. */
  rules?: readonly MemberRule[];
  /**
   * What to do when thinking sent back no longer matches what came before it, which happens when a session
   * trims items or changes its instructions or tools midway. Unset, such a request can be refused with a 400.
   * 'drop_thinking' asks the API to leave that thinking out instead (the thinking-binding-controls beta).
   */
  changedHistory?: 'drop_thinking';
  /** Extra request fields, for example `{ output_config: { effort: 'high' } }`, and extra headers such as `anthropic-beta`. */
  body?: Record<string, unknown>;
  headers?: Record<string, string>;
  /** How many of the newest items compact() keeps as they are. */
  keepRecent?: number;
  /** Called with the usage of every request, compaction included. */
  onUsage?: (usage: Usage) => void;
  now?: () => number;
};

const PROVIDER = 'anthropic';
/** A 5-minute cache write costs 1.25 times the input price. */
const CACHE_WRITE_RATE = 1.25;

type Block = Record<string, unknown>;
type Message = { role: 'user' | 'assistant'; content: Block[] };
const textBlock = (text: string): Block => ({ type: 'text', text });
const isToolUse = (block: unknown): block is Block & { id: string; name: string } =>
  isRecord(block) && block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string';
const memberOf = (block: Block): string | undefined => (block.toolset_name === 'browser' && typeof block.name === 'string' ? block.name : undefined);

/**
 * Turns to messages. A reply Claude wrote goes back as it came and each of its calls is answered in the
 * next user message. Any other reply is rebuilt: a call is sent as a plain tool call when its tool is a
 * plain tool here, and told as text when a toolset member would carry it, since only Claude's own member
 * call has the member's form. A reply with member calls is also rebuilt when this request has no toolset.
 */
function toMessages(items: Item[], plan: ToolPlan): Message[] {
  const messages: Message[] = [];
  const push = (role: Message['role'], blocks: Block[]): void => {
    const last = messages.at(-1);
    if (blocks.length === 0) return;
    if (last && last.role === 'user' && role === 'user') last.content.push(...blocks);
    else messages.push({ role, content: blocks });
  };
  const plain = new Set(plan.plain.map((tool) => tool.name));
  for (const turn of toTurns(items, PROVIDER)) {
    if (turn.role === 'user') {
      push('user', [textBlock(turn.text)]);
    } else if (turn.sealed && (plan.toolset || !turn.sealed.some((block) => isToolUse(block) && memberOf(block)))) {
      const results = new Map(turn.calls.map((call) => [call.id, call.result]));
      push('assistant', turn.sealed.filter(isRecord));
      push(
        'user',
        turn.sealed.filter(isToolUse).map((block) => toolResultBlock(block.id, results.get(block.id) ?? NOT_RUN, memberOf(block))),
      );
    } else {
      const native = turn.calls.filter((call) => plain.has(call.name));
      const told = turn.calls.filter((call) => !plain.has(call.name));
      push('assistant', [
        ...(turn.text ? [textBlock(turn.text)] : []),
        ...native.map((call) => ({ type: 'tool_use', id: call.id, name: call.name, input: call.args })),
      ]);
      push('user', [
        ...native.map((call) => toolResultBlock(call.id, call.result)),
        ...(told.length > 0
          ? [textBlock(['Earlier steps, already carried out:', ...told.map((call) => `${call.name} ${JSON.stringify(call.args)}: ${resultText(call.result).text}`)].join('\n'))]
          : []),
      ]);
    }
  }
  if (messages[0]?.role === 'assistant') messages.unshift({ role: 'user', content: [textBlock('(The start of this conversation is not shown.)')] });
  return messages;
}

const presented = (plan: ToolPlan): unknown[] => [
  ...(plan.toolset ? [plan.toolset] : []),
  // A server tool (Anthropic's web search) is offered by its type and run by the API inside this call.
  ...plan.plain.map((tool) => (tool.server ? { type: tool.server, name: tool.name } : { name: tool.name, description: tool.description, input_schema: tool.inputs })),
];

const withoutThinking = (reply: unknown[]): unknown[] => reply.filter((block) => !(isRecord(block) && (block.type === 'thinking' || block.type === 'redacted_thinking')));

export class ClaudeModel implements Model {
  readonly kind = 'claude';
  readonly name: string;
  readonly contextTokens: number;
  readonly #price: () => Price;
  readonly supports: ModelSupports = { steering: true, answerLaterTools: false, ownBrowserTools: true };
  readonly #opts: ClaudeModelOptions;
  readonly #url: string;
  readonly #now: () => number;

  constructor(opts: ClaudeModelOptions) {
    this.#opts = opts;
    this.#now = opts.now ?? Date.now;
    this.#url = (opts.baseUrl ?? 'https://api.anthropic.com').replace(/\/+$/, '').replace(/\/v1$/, '') + '/v1/messages';
    this.name = opts.name ?? opts.model;
    this.contextTokens = opts.contextTokens ?? 200_000;
    this.#price = livePrice(opts.model, opts.price);
  }

  get price(): Price {
    return this.#price();
  }

  #plan(tools: Tool[]): ToolPlan {
    return planTools(tools, this.#opts.rules ?? BROWSER_RULES);
  }

  /** One browser toolset entry, with the members no Browsy tool carries switched off, then the other tools as plain tools. */
  present(tools: Tool[]): unknown[] {
    return presented(this.#plan(tools));
  }

  async complete(req: CompleteRequest): Promise<CompleteReply> {
    const started = this.#now();
    const plan = this.#plan(req.tools);
    const extra = this.#opts.body ?? {};
    const drop = this.#opts.changedHistory === 'drop_thinking';
    // Old browser results go as their first line; a reply whose reasoning was bound to a result cut since loses that reasoning, as compact() does.
    const messages = toMessages(shortenOld(req.items, req.tools, (item) => mapSealed([item], PROVIDER, withoutThinking)[0] ?? item), plan);
    const post = (): Promise<unknown> => postJson({
      label: `claude model "${this.name}"`,
      url: this.#url,
      headers: { 'x-api-key': this.#opts.apiKey, 'anthropic-version': '2026-10-21', ...(drop ? { 'anthropic-beta': 'thinking-binding-controls-2026-08-01' } : {}), ...this.#opts.headers },
      body: {
        model: this.#opts.model,
        max_tokens: this.#opts.maxOutputTokens ?? 16_000,
        // The breakpoint sits on the last block and moves forward each turn, so what was already sent is read from the cache.
        cache_control: { type: 'ephemeral' },
        ...(drop ? { thinking: { type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } } } : {}),
        ...(req.instructions ? { system: req.instructions } : {}),
        messages,
        ...(req.tools.length > 0 ? { tools: presented(plan) } : {}),
        ...extra,
        ...(req.output ? { output_config: { ...(isRecord(extra.output_config) ? extra.output_config : {}), format: { type: 'json_schema', schema: closed(req.output) } } } : {}),
      },
      secret: this.#opts.apiKey,
      signal: req.signal,
    });
    // A long server-side search can pause the turn: the paused reply is sent back unchanged and the API
    // goes on from there. The parts make one reply, kept whole so the next turn sends back every search block.
    const content: unknown[] = [];
    const counts = { input: 0, output: 0, cached: 0, written: 0 };
    let body: Record<string, unknown>;
    for (;;) {
      const got = await post();
      if (!isRecord(got) || !Array.isArray(got.content)) throw new Error(`claude model "${this.name}": malformed response (no content array)`);
      body = got;
      if (body.stop_reason === 'refusal') {
        const category = isRecord(body.stop_details) && typeof body.stop_details.category === 'string' ? ` (${body.stop_details.category})` : '';
        throw new Error(`claude model "${this.name}": the request was refused${category}`);
      }
      const part = got.content as unknown[];
      content.push(...part);
      const written = countOf(body.usage, 'cache_creation_input_tokens');
      const cached = countOf(body.usage, 'cache_read_input_tokens');
      counts.input += countOf(body.usage, 'input_tokens') + cached + written;
      counts.output += countOf(body.usage, 'output_tokens');
      counts.cached += cached;
      counts.written += written;
      if (body.stop_reason !== 'pause_turn') break;
      const last = messages.at(-1);
      if (last?.role === 'assistant') last.content.push(...part.filter(isRecord));
      else messages.push({ role: 'assistant', content: part.filter(isRecord) });
    }

    const at = this.#now();
    const items: Item[] = content.length > 0 ? [sealReply(PROVIDER, content, at)] : [];
    for (const block of content) {
      if (!isRecord(block)) continue;
      if (block.type === 'text' && typeof block.text === 'string' && block.text) items.push({ kind: 'message', role: 'assistant', text: block.text, at });
      if (!isToolUse(block)) continue;
      const input = isRecord(block.input) ? block.input : {};
      const member = memberOf(block);
      const rule = member ? plan.rules.get(member) : undefined;
      items.push({ kind: 'tool_call', id: block.id, name: rule?.tool ?? block.name, args: rule ? rule.args(input) : input, at });
    }
    const usage = usageOf(
      this.price,
      counts,
      at - started,
      CACHE_WRITE_RATE,
    );
    this.#opts.onUsage?.(usage);
    const stop = body.stop_reason === 'tool_use' ? 'tool' : body.stop_reason === 'max_tokens' || body.stop_reason === 'model_context_window_exceeded' ? 'length' : 'end';
    return { items, usage, stop };
  }

  async compact(items: Item[]): Promise<Item[]> {
    const compacted = await compactItems(this, items, this.#opts.keepRecent ?? 8, this.#now);
    return compacted === items ? items : mapSealed(compacted, PROVIDER, withoutThinking);
  }
}

/** Structured output wants every object closed ("additionalProperties must be explicitly set to false"). */
function closed(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(closed);
  if (!isRecord(schema)) return schema;
  const out: Record<string, unknown> = Object.fromEntries(Object.entries(schema).map(([k, v]) => [k, k === 'properties' && isRecord(v) ? Object.fromEntries(Object.entries(v).map(([p, s]) => [p, closed(s)])) : closed(v)]));
  if (out.type === 'object' && out.additionalProperties === undefined) out.additionalProperties = false;
  return out;
}
