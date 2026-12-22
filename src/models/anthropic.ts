import type { ChatMessage, ModelEndpoint, ModelReply, ModelRequest, ToolCall } from '../contracts.ts';
import { isRecord, postJson, toolChoiceOf } from './http.ts';

type Block =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; tool_use_id: string; content: string; is_error?: boolean };
type WireMessage = { role: 'user' | 'assistant'; content: Block[] };

/** Tool results and user text that follow each other share one user message, tool results first. */
function toWire(messages: ChatMessage[]): WireMessage[] {
  const out: WireMessage[] = [];
  const push = (role: WireMessage['role'], blocks: Block[]): void => {
    const last = out.at(-1);
    if (last && last.role === role && role === 'user') last.content.push(...blocks);
    else out.push({ role, content: blocks });
  };
  for (const message of messages) {
    if (message.role === 'user') push('user', [{ type: 'text', text: message.text }]);
    else if (message.role === 'tool') {
      push('user', [
        { type: 'tool_result', tool_use_id: message.callId, content: message.text, ...(message.isError ? { is_error: true } : {}) },
      ]);
    } else {
      const blocks: Block[] = message.text ? [{ type: 'text', text: message.text }] : [];
      for (const call of message.calls) blocks.push({ type: 'tool_use', id: call.id, name: call.name, input: call.args });
      push('assistant', blocks.length > 0 ? blocks : [{ type: 'text', text: '(no reply)' }]);
    }
  }
  return out;
}

function fromWire(body: unknown): ModelReply {
  if (!isRecord(body) || !Array.isArray(body.content)) throw new Error('anthropic: malformed response (no content array)');
  const texts: string[] = [];
  const calls: ToolCall[] = [];
  for (const block of body.content) {
    if (!isRecord(block)) continue;
    if (block.type === 'text' && typeof block.text === 'string') texts.push(block.text);
    if (block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
      calls.push({ id: block.id, name: block.name, args: isRecord(block.input) ? block.input : {} });
    }
  }
  const usage = isRecord(body.usage) ? body.usage : {};
  const count = (key: string): number => (typeof usage[key] === 'number' ? usage[key] : 0);
  const stop = body.stop_reason === 'tool_use' ? 'tool' : body.stop_reason === 'max_tokens' ? 'length' : 'end';
  return {
    text: texts.join('\n'),
    calls,
    usage: {
      cached: count('cache_read_input_tokens'),
      input: count('input_tokens') + count('cache_read_input_tokens') + count('cache_creation_input_tokens'),
      output: count('output_tokens'),
    },
    stop,
  };
}

/** Anthropic Messages API. The model id is chosen per call. */
/** Models that refused a forced tool call: asked without forcing from then on. */
const NO_FORCED_TOOLS = new Set<string>();

export function anthropicEndpoint(opts: { name: string; baseUrl?: string; apiKey: string; contextTokens?: number }): ModelEndpoint {
  // A base address given with its /v1 (as people copy it) is the same address: /v1/messages is added here.
  const url = (opts.baseUrl ?? 'https://api.anthropic.com').replace(/\/+$/, '').replace(/\/v1$/, '') + '/v1/messages';
  return {
    name: opts.name,
    kind: 'anthropic',
    contextTokens: opts.contextTokens ?? 200_000,
    async complete(model: string, req: ModelRequest): Promise<ModelReply> {
      const choice = toolChoiceOf(req);
      // Some models refuse a forced tool call ("tool_choice: type tool and any are not supported for this
      // model"). For those, the call is left to the model and the instructions name the tool instead.
      const forced = typeof choice === 'string' ? choice !== 'auto' && choice !== 'none' : true;
      const send = (unforced: boolean) => {
        const named = typeof choice === 'string' ? 'one of the tools' : `the ${choice.name} tool`;
        const body = {
          model,
          max_tokens: req.maxTokens ?? 4096,
          // Automatic caching: the breakpoint sits on the last block and moves forward each turn,
          // so everything already sent is billed at the cached rate as long as history is only added to.
          cache_control: { type: 'ephemeral' },
          system: unforced ? `${req.system}\nAnswer only by calling ${named}, once.` : req.system,
          messages: toWire(req.messages),
          ...(req.tools.length > 0
            ? {
                tools: req.tools.map((tool) => ({ name: tool.name, description: tool.description, input_schema: tool.schema })),
                tool_choice: unforced ? { type: 'auto' } : typeof choice === 'string' ? { type: choice } : { type: 'tool', name: choice.name },
              }
            : {}),
        };
        return postJson({ label: `anthropic endpoint "${opts.name}"`, url, headers: { 'x-api-key': opts.apiKey, 'anthropic-version': '2026-10-21' }, body, secret: opts.apiKey, signal: req.signal });
      };
      if (forced && req.tools.length > 0 && !NO_FORCED_TOOLS.has(model)) {
        try {
          return fromWire(await send(false));
        } catch (error) {
          if (!(error instanceof Error) || !/tool_choice[^]*not supported/i.test(error.message)) throw error;
          NO_FORCED_TOOLS.add(model);
        }
      }
      return fromWire(await send(forced && req.tools.length > 0));
    },
  };
}
