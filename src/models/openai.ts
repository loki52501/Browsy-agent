import type { ChatMessage, ModelEndpoint, ModelReply, ModelRequest, ToolCall } from '../contracts.ts';
import { isRecord, postJson, toolChoiceOf } from './http.ts';

function toWire(system: string, messages: ChatMessage[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [{ role: 'system', content: system }];
  for (const message of messages) {
    if (message.role === 'user') out.push({ role: 'user', content: message.text });
    else if (message.role === 'tool') {
      out.push({ role: 'tool', tool_call_id: message.callId, content: message.isError ? `Error: ${message.text}` : message.text });
    } else {
      out.push({
        role: 'assistant',
        content: message.text || null,
        ...(message.calls.length > 0
          ? {
              tool_calls: message.calls.map((call) => ({
                id: call.id,
                type: 'function',
                function: { name: call.name, arguments: JSON.stringify(call.args) },
              })),
            }
          : {}),
      });
    }
  }
  return out;
}

function fromWire(body: unknown): ModelReply {
  const choice = isRecord(body) && Array.isArray(body.choices) ? body.choices[0] : undefined;
  if (!isRecord(choice) || !isRecord(choice.message)) throw new Error('openai: malformed response (no choices[0].message)');
  const message = choice.message;
  const texts = typeof message.content === 'string' && message.content ? [message.content] : [];
  const calls: ToolCall[] = [];
  for (const raw of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
    if (!isRecord(raw) || !isRecord(raw.function) || typeof raw.function.name !== 'string') continue;
    const name = raw.function.name;
    const source = typeof raw.function.arguments === 'string' ? raw.function.arguments : '';
    let args: Record<string, unknown> = {};
    try {
      const parsed: unknown = source.trim() ? JSON.parse(source) : {};
      if (!isRecord(parsed)) throw new Error('not an object');
      args = parsed;
    } catch {
      texts.push(`[The arguments of the ${name} call were not a JSON object and were dropped: ${source.slice(0, 120)}]`);
    }
    calls.push({ id: typeof raw.id === 'string' ? raw.id : `call_${calls.length}`, name, args });
  }
  const usage = isRecord(body) && isRecord(body.usage) ? body.usage : {};
  const count = (key: string): number => (typeof usage[key] === 'number' ? usage[key] : 0);
  const stop = calls.length > 0 || choice.finish_reason === 'tool_calls' ? 'tool' : choice.finish_reason === 'length' ? 'length' : 'end';
  return { text: texts.join('\n'), calls, usage: { input: count('prompt_tokens'), output: count('completion_tokens'), ...(isRecord(usage.prompt_tokens_details) && typeof usage.prompt_tokens_details.cached_tokens === 'number' ? { cached: usage.prompt_tokens_details.cached_tokens } : {}) }, stop };
}

/** OpenAI-style Chat Completions. Any compatible provider works by changing baseUrl. The model id is chosen per call. */
export function openaiEndpoint(opts: { name: string; baseUrl?: string; apiKey: string; contextTokens?: number }): ModelEndpoint {
  const url = (opts.baseUrl ?? 'https://api.openai.com/v1').replace(/\/+$/, '') + '/chat/completions';
  return {
    name: opts.name,
    kind: 'openai',
    contextTokens: opts.contextTokens ?? 128_000,
    async complete(model: string, req: ModelRequest): Promise<ModelReply> {
      const choice = toolChoiceOf(req);
      const body = {
        model,
        messages: toWire(req.system, req.messages),
        ...(req.maxTokens ? { max_completion_tokens: req.maxTokens } : {}),
        ...(req.tools.length > 0
          ? {
              tools: req.tools.map((tool) => ({
                type: 'function',
                function: { name: tool.name, description: tool.description, parameters: tool.schema },
              })),
              tool_choice: typeof choice === 'string' ? choice : { type: 'function', function: { name: choice.name } },
            }
          : {}),
      };
      const reply = await postJson({
        label: `openai endpoint "${opts.name}"`,
        url,
        headers: { authorization: `Bearer ${opts.apiKey}` },
        body,
        secret: opts.apiKey,
        signal: req.signal,
      });
      return fromWire(reply);
    },
  };
}
