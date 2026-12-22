// ChatModel: every tool as a plain function tool, over an existing endpoint (src/models/openai.ts for any
// provider that speaks Chat Completions, or src/models/anthropic.ts). The endpoint owns the request shape:
//   https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create.md
import type { ChatMessage, CompleteReply, CompleteRequest, Item, Model, ModelEndpoint, ModelSupports, Tool, Usage } from '../contracts.ts';
import type { Price } from './items.ts';
import { compactItems, resultText, shortenOld, toTurns, usageOf } from './items.ts';
import { livePrice } from './prices.ts';

export type ChatModelOptions = {
  endpoint: ModelEndpoint;
  /** The model id the endpoint serves. */
  model: string;
  /** USD per million tokens, or where to read it at each call. Needed for a model that is not in the price list. */
  price?: Price | (() => Price);
  name?: string;
  /** How many of the newest items compact() keeps as they are. */
  keepRecent?: number;
  /** Called with the usage of every request, compaction included. */
  onUsage?: (usage: Usage) => void;
  now?: () => number;
};

const outputRule = (schema: Record<string, unknown>): string =>
  `\n\nGive your final answer as one JSON object that matches this JSON schema, with nothing before or after it:\n${JSON.stringify(schema)}`;

function toMessages(items: Item[]): ChatMessage[] {
  const messages: ChatMessage[] = [];
  for (const turn of toTurns(items, 'chat')) {
    if (turn.role === 'user') messages.push({ role: 'user', text: turn.text });
    else {
      messages.push({ role: 'assistant', text: turn.text, calls: turn.calls.map(({ id, name, args }) => ({ id, name, args })) });
      for (const call of turn.calls) {
        const { text, isError } = resultText(call.result);
        messages.push({ role: 'tool', callId: call.id, text, ...(isError ? { isError } : {}) });
      }
    }
  }
  return messages;
}

export class ChatModel implements Model {
  readonly kind = 'chat';
  readonly name: string;
  readonly contextTokens: number;
  readonly #price: () => Price;
  readonly supports: ModelSupports = { steering: true, answerLaterTools: false, ownBrowserTools: false };
  readonly #opts: ChatModelOptions;
  readonly #now: () => number;

  constructor(opts: ChatModelOptions) {
    this.#opts = opts;
    this.#now = opts.now ?? Date.now;
    this.name = opts.name ?? opts.model;
    this.contextTokens = opts.endpoint.contextTokens;
    this.#price = livePrice(opts.model, opts.price);
  }

  get price(): Price {
    return this.#price();
  }

  present(tools: Tool[]): unknown[] {
    return this.#opts.endpoint.kind === 'anthropic'
      ? tools.map((tool) => ({ name: tool.name, description: tool.description, input_schema: tool.inputs }))
      : tools.map((tool) => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.inputs } }));
  }

  async complete(req: CompleteRequest): Promise<CompleteReply> {
    const started = this.#now();
    const reply = await this.#opts.endpoint.complete(this.#opts.model, {
      system: req.instructions + (req.output ? outputRule(req.output) : ''),
      messages: toMessages(shortenOld(req.items, req.tools)),
      tools: req.tools.map((tool) => ({ name: tool.name, description: tool.description, schema: tool.inputs })),
      signal: req.signal,
    });
    const at = this.#now();
    const items: Item[] = reply.text ? [{ kind: 'message', role: 'assistant', text: reply.text, at }] : [];
    for (const call of reply.calls) items.push({ kind: 'tool_call', id: call.id, name: call.name, args: call.args, at });
    const usage = usageOf(this.price, reply.usage, at - started);
    this.#opts.onUsage?.(usage);
    return { items, usage, stop: reply.stop };
  }

  compact(items: Item[]): Promise<Item[]> {
    return compactItems(this, items, this.#opts.keepRecent ?? 8, this.#now);
  }
}
