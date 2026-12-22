// The AI layer's tap: every model call through the router becomes an `llm` span named by its purpose,
// with the model and endpoint, the token counts, cost, stop reason and the shape of the prompt. The
// prompt and reply go to the payload; the system prompt and tools are shared blobs. Ported from
// CATScan's TracedLlm; Browsy's router has no purpose field, so the judge's forced tool names it.
import type { Model, ModelChoice, ModelReply, ModelRequest, ModelRouter } from '../../contracts.ts';
import { toolChoiceOf } from '../../models/http.ts';
import type { SpanTokens } from '../model.ts';
import type { Telemetry } from '../Telemetry.ts';
import { isRecord } from '../../models/http.ts';
import { serverSearchesIn, WEB_SEARCH } from '../../tools/search.ts';

/** Browsy's usage counts cached tokens inside `input`; a span counts fresh input and cache reads apart. */
export function tokensOf(usage: ModelReply['usage']): SpanTokens {
  const cached = usage.cached ?? 0;
  return { input: Math.max(0, usage.input - cached), output: usage.output, cacheRead: cached, cacheWrite: 0 };
}

/** "loop" for an agent's turn, "loop.final" for its out-of-steps answer, else the forced tool (pick_task, name_task, split_tasks). */
export function purposeOf(req: ModelRequest): string {
  const choice = toolChoiceOf(req);
  if (typeof choice === 'object') return choice.name;
  return choice === 'none' ? 'loop.final' : 'loop';
}

/** Characters of each part of the prompt: what makes a call big. */
function promptShape(req: ModelRequest): Record<string, number> {
  return {
    systemChars: req.system.length,
    toolsChars: req.tools.length === 0 ? 0 : JSON.stringify(req.tools).length,
    messageChars: req.messages.reduce((n, m) => n + m.text.length + (m.role === 'assistant' ? JSON.stringify(m.calls).length : 0), 0),
    messages: req.messages.length,
  };
}

export function traceRouter<R extends Pick<ModelRouter, 'complete'>>(router: R, telemetry: Telemetry): R {
  return {
    ...router,
    complete(choice: ModelChoice, req: ModelRequest): Promise<ModelReply> {
      return telemetry.span({ kind: 'llm', name: purposeOf(req), model: choice.model, attrs: { maxTokens: req.maxTokens ?? null, ...promptShape(req) } }, async (span) => {
        span.update({ providerId: choice.endpoint });
        const shared = { system: req.system, tools: req.tools };
        span.payload({ input: { messages: req.messages }, shared });
        const reply = await router.complete(choice, req);
        span.update({ tokens: tokensOf(reply.usage) });
        span.set({ stop: reply.stop, calls: reply.calls.length, toolCalls: reply.calls.map((c) => c.id) });
        span.payload({ input: { messages: req.messages }, output: { text: reply.text, calls: reply.calls }, shared });
        return reply;
      });
    },
  };
}

/**
 * The same span for a Model that makes its own requests (ClaudeModel), where no router sits in between.
 * A request the model makes while compacting is inside a `compact` span, which has no tokens of its own.
 */
export function traceModel(model: Model, telemetry: Telemetry, providerId: string): Model {
  const start = (name: string, attrs: Record<string, number>) => ({ kind: 'llm' as const, name, model: model.name, attrs });
  return {
    name: model.name,
    kind: model.kind,
    contextTokens: model.contextTokens,
    get price() {
      return model.price;
    },
    supports: model.supports,
    present: (tools) => model.present(tools),
    compact: (items) =>
      telemetry.span(start('compact', { items: items.length }), async (span) => {
        span.update({ providerId });
        return model.compact(items);
      }),
    complete: (req) =>
      telemetry.span(start('loop', { systemChars: req.instructions.length, items: req.items.length, tools: req.tools.length }), async (span) => {
        span.update({ providerId });
        const shared = { system: req.instructions, tools: model.present(req.tools) };
        span.payload({ input: { items: req.items }, shared });
        const reply = await model.complete(req);
        span.update({ tokens: tokensOf(reply.usage) });
        // The ids of the tool calls it asked for: each tool span carries its call id, so CATScan links them.
        const asked = reply.items.flatMap((item) => (item.kind === 'tool_call' ? [item.id] : []));
        span.set({ stop: reply.stop, calls: asked.length, toolCalls: asked });
        span.payload({ input: { items: req.items }, output: { items: reply.items }, shared });
        // A search the API ran inside this call (Anthropic's server web search) is a tool span like any other search.
        const at = Date.now();
        for (const item of reply.items) {
          if (item.kind !== 'reasoning' || !isRecord(item.sealed) || !Array.isArray(item.sealed.reply)) continue;
          for (const search of serverSearchesIn(item.sealed.reply)) {
            telemetry.record({ kind: 'tool', name: WEB_SEARCH, startedAt: at, endedAt: at, status: search.error ? 'error' : 'ok', error: search.error ?? null, attrs: { query: search.query, sources: search.sources, by: 'anthropic' } });
          }
        }
        return reply;
      }),
  };
}
