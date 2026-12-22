// OpenAIModel: the Responses API with our tools as function tools. The computer tool comes later.
// Request and reply shapes follow these pages, read 2026-12-21:
//   https://developers.openai.com/api/reference/resources/responses/methods/create.md
//   https://platform.openai.com/docs/guides/function-calling.md
//   https://platform.openai.com/docs/guides/reasoning.md   (reasoning without stored responses; assistant `phase`)
//   https://platform.openai.com/docs/guides/structured-outputs.md
// Nothing is stored at OpenAI (`store: false`): our items are the conversation, and in that mode reasoning
// items arrive with `encrypted_content`. Each reply's output is kept whole and sent back as it came, so
// encrypted reasoning, message ids and `phase` all survive.
import type { CompleteReply, CompleteRequest, Item, Model, ModelSupports, Tool, ToolResult, Usage } from '../contracts.ts';
import { isRecord, postJson } from './http.ts';
import type { Price } from './items.ts';
import { compactItems, countOf, NOT_RUN, resultImages, resultText, sealReply, shortenOld, toTurns, usageOf } from './items.ts';
import { livePrice } from './prices.ts';

export type OpenAIModelOptions = {
  apiKey: string;
  model: string;
  baseUrl?: string;
  contextTokens?: number;
  /** USD per million tokens, or where to read it at each call. Needed for a model that is not in the price list. */
  price?: Price | (() => Price);
  name?: string;
  /** Extra request fields, for example `{ reasoning: { effort: 'high' } }`. */
  body?: Record<string, unknown>;
  /** How many of the newest items compact() keeps as they are. */
  keepRecent?: number;
  /** Called with the usage of every request, compaction included. */
  onUsage?: (usage: Usage) => void;
  now?: () => number;
};

const PROVIDER = 'openai';

function resultOutput(result: ToolResult): unknown {
  const { text, isError } = resultText(result);
  const images = resultImages(result);
  const shown = isError ? `Error: ${text}` : text;
  if (images.length === 0) return shown;
  return [{ type: 'input_text', text: shown }, ...images.map((image) => ({ type: 'input_image', image_url: `data:${image.mime};base64,${image.base64}` }))];
}

function toInput(items: Item[]): unknown[] {
  const input: unknown[] = [];
  for (const turn of toTurns(items, PROVIDER)) {
    if (turn.role === 'user') {
      input.push({ role: 'user', content: turn.text });
      continue;
    }
    const results = new Map(turn.calls.map((call) => [call.id, call.result]));
    let asked = turn.calls.map((call) => call.id);
    if (turn.sealed) {
      input.push(...turn.sealed);
      // Every call in the reply is answered, including one the session did not keep.
      asked = turn.sealed.flatMap((part) => (isRecord(part) && part.type === 'function_call' && typeof part.call_id === 'string' ? [part.call_id] : []));
    } else {
      if (turn.text) input.push({ role: 'assistant', content: turn.text });
      for (const call of turn.calls) input.push({ type: 'function_call', call_id: call.id, name: call.name, arguments: JSON.stringify(call.args) });
    }
    for (const id of asked) input.push({ type: 'function_call_output', call_id: id, output: resultOutput(results.get(id) ?? NOT_RUN) });
  }
  return input;
}

function parseArgs(source: unknown): Record<string, unknown> {
  try {
    const parsed: unknown = typeof source === 'string' && source.trim() ? JSON.parse(source) : {};
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export class OpenAIModel implements Model {
  readonly kind = 'openai';
  readonly name: string;
  readonly contextTokens: number;
  readonly #price: () => Price;
  readonly supports: ModelSupports = { steering: true, answerLaterTools: false, ownBrowserTools: false };
  readonly #opts: OpenAIModelOptions;
  readonly #url: string;
  readonly #now: () => number;

  constructor(opts: OpenAIModelOptions) {
    this.#opts = opts;
    this.#now = opts.now ?? Date.now;
    this.#url = (opts.baseUrl ?? 'https://api.openai.com/v1').replace(/\/+$/, '') + '/responses';
    this.name = opts.name ?? opts.model;
    this.contextTokens = opts.contextTokens ?? 128_000;
    this.#price = livePrice(opts.model, opts.price);
  }

  get price(): Price {
    return this.#price();
  }

  /** `strict: false` because a tool's schema is not required to meet strict mode's rules (every field required, no extra fields). */
  present(tools: Tool[]): unknown[] {
    return tools.map((tool) => ({ type: 'function', name: tool.name, description: tool.description, parameters: tool.inputs, strict: false }));
  }

  async complete(req: CompleteRequest): Promise<CompleteReply> {
    const started = this.#now();
    const extra = this.#opts.body ?? {};
    const body = await postJson({
      label: `openai model "${this.name}"`,
      url: this.#url,
      headers: { authorization: `Bearer ${this.#opts.apiKey}` },
      body: {
        model: this.#opts.model,
        instructions: req.instructions,
        input: toInput(shortenOld(req.items, req.tools)),
        ...(req.tools.length > 0 ? { tools: this.present(req.tools) } : {}),
        store: false,
        ...extra,
        ...(req.output ? { text: { ...(isRecord(extra.text) ? extra.text : {}), format: { type: 'json_schema', name: 'answer', schema: req.output } } } : {}),
      },
      secret: this.#opts.apiKey,
      signal: req.signal,
    });
    if (!isRecord(body) || !Array.isArray(body.output)) throw new Error(`openai model "${this.name}": malformed response (no output array)`);
    if (body.status === 'failed') {
      const message = isRecord(body.error) && typeof body.error.message === 'string' ? body.error.message : 'no reason given';
      throw new Error(`openai model "${this.name}": the response failed: ${message}`);
    }

    const at = this.#now();
    const items: Item[] = body.output.length > 0 ? [sealReply(PROVIDER, body.output, at)] : [];
    let called = false;
    for (const part of body.output) {
      if (!isRecord(part)) continue;
      if (part.type === 'message' && Array.isArray(part.content)) {
        const text = part.content
          .map((piece) => (isRecord(piece) && typeof piece.text === 'string' ? piece.text : isRecord(piece) && typeof piece.refusal === 'string' ? piece.refusal : ''))
          .join('');
        if (text) items.push({ kind: 'message', role: 'assistant', text, at });
      } else if (part.type === 'function_call' && typeof part.call_id === 'string' && typeof part.name === 'string') {
        called = true;
        items.push({ kind: 'tool_call', id: part.call_id, name: part.name, args: parseArgs(part.arguments), at });
      }
    }
    const cutShort = body.status === 'incomplete' && isRecord(body.incomplete_details) && body.incomplete_details.reason === 'max_output_tokens';
    const usage = usageOf(
      this.price,
      {
        input: countOf(body.usage, 'input_tokens'),
        output: countOf(body.usage, 'output_tokens'),
        ...(isRecord(body.usage) && isRecord(body.usage.input_tokens_details) ? { cached: countOf(body.usage.input_tokens_details, 'cached_tokens') } : {}),
      },
      at - started,
    );
    this.#opts.onUsage?.(usage);
    return { items, usage, stop: called ? 'tool' : cutShort ? 'length' : 'end' };
  }

  compact(items: Item[]): Promise<Item[]> {
    return compactItems(this, items, this.#opts.keepRecent ?? 8, this.#now);
  }
}
