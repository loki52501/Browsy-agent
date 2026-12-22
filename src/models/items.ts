// What every Model kind shares: the conversation shape a provider needs, how a tool result reads as text,
// how a provider's own reply is kept for replay, cost from the price, and compaction.
import type { CompleteReply, Item, Model, Tool, ToolResult, Usage } from '../contracts.ts';
import { isRecord } from './http.ts';

type ItemOf<K extends Item['kind']> = Extract<Item, { kind: K }>;

/** One tool call of a reply and its result. A call the session never answered carries NOT_RUN. */
export type Call = { id: string; name: string; args: Record<string, unknown>; result: ToolResult };

/**
 * A conversation as every provider needs it: user text and model replies in order, each reply owning the
 * results of its calls. `sealed` is the provider's own reply as it was received, present only for replies
 * this provider wrote; it is sent back unchanged, so the provider's reasoning stays valid.
 */
export type Turn = { role: 'user'; text: string } | { role: 'assistant'; sealed?: unknown[]; text: string; calls: Call[] };

export const NOT_RUN: ToolResult = { kind: 'error', errorClass: 'not_run', message: 'Not executed.' };

/**
 * The first item of every reply: the provider's raw reply, opaque to everyone else.
 * It rides in a reasoning item because that is the one item kind a session passes back untouched.
 */
export const sealReply = (provider: string, reply: unknown[], at: number): ItemOf<'reasoning'> => ({
  kind: 'reasoning',
  provider,
  sealed: { reply },
  at,
});

const sealedReply = (item: ItemOf<'reasoning'>, provider: string): unknown[] | undefined =>
  item.provider === provider && isRecord(item.sealed) && Array.isArray(item.sealed.reply) ? item.sealed.reply : undefined;

/** The same items with each of this provider's sealed replies rewritten, for a provider whose reasoning does not survive an edit. */
export function mapSealed(items: Item[], provider: string, rewrite: (reply: unknown[]) => unknown[]): Item[] {
  return items.map((item) => {
    const reply = item.kind === 'reasoning' ? sealedReply(item, provider) : undefined;
    return item.kind === 'reasoning' && reply ? sealReply(provider, rewrite(reply), item.at) : item;
  });
}

const SUMMARY_PREFIX = 'Summary of the work so far:\n';

/**
 * Items to turns. A result joins its call wherever it sits, so a message that arrived while tools ran
 * follows the results. A result whose call is gone (trimmed away) becomes user text. Reasoning of another
 * provider is dropped: only its writer can read it.
 */
export function toTurns(items: Item[], provider: string): Turn[] {
  const turns: Turn[] = [];
  const calls = new Map<string, Call>();
  let open: Extract<Turn, { role: 'assistant' }> | undefined;
  const reply = (sealed?: unknown[]): Extract<Turn, { role: 'assistant' }> => {
    open = { role: 'assistant', ...(sealed ? { sealed } : {}), text: '', calls: [] };
    turns.push(open);
    return open;
  };
  const user = (text: string): void => {
    open = undefined;
    turns.push({ role: 'user', text });
  };
  for (const item of items) {
    if (item.kind === 'summary') user(SUMMARY_PREFIX + item.text);
    else if (item.kind === 'message' && item.role === 'user') user(item.text);
    else if (item.kind === 'reasoning') {
      const sealed = sealedReply(item, provider);
      if (sealed) reply(sealed);
    } else if (item.kind === 'message') {
      const turn = open ?? reply();
      turn.text = turn.text ? `${turn.text}\n${item.text}` : item.text;
    } else if (item.kind === 'tool_call') {
      const call: Call = { id: item.id, name: item.name, args: item.args, result: NOT_RUN };
      (open ?? reply()).calls.push(call);
      calls.set(item.id, call);
    } else {
      const call = calls.get(item.callId);
      if (call) call.result = item.result;
      else user(`Result of an earlier tool call:\n${resultText(item.result).text}`);
      open = undefined;
    }
  }
  return turns;
}

/** A tool result as the model reads it. `isError` is for providers that flag a failed call. */
export function resultText(result: ToolResult): { text: string; isError: boolean } {
  if (result.kind === 'ok') return { text: [result.output, result.changed].filter(Boolean).join('\n\n') || 'ok', isError: false };
  if (result.kind === 'error') return { text: `${result.errorClass}: ${result.message}`, isError: true };
  if (result.kind === 'needs_you') {
    return { text: `Not done. The person has to decide first (${result.reason}): ${result.question}`, isError: false };
  }
  return { text: `Started. The answer arrives later (handle ${result.handle}).`, isError: false };
}

/** A picture a tool returned. The browser tools list theirs in `data.images` of an ok result. */
export type ResultImage = { mime: string; base64: string };

export function resultImages(result: ToolResult): ResultImage[] {
  const images = result.kind === 'ok' && isRecord(result.data) ? result.data.images : undefined;
  if (!Array.isArray(images)) return [];
  return images.flatMap((image) => (isRecord(image) && typeof image.mime === 'string' && typeof image.base64 === 'string' ? [{ mime: image.mime, base64: image.base64 }] : []));
}

/** A browser tool's result goes to the model whole for this many replies at least, and for at most twice as many. */
export const KEEP_WHOLE = 5;

/**
 * The replies whose browser results are shortened once `replies` replies have been made. It is a multiple of
 * KEEP_WHOLE, so it moves once every KEEP_WHOLE replies: between moves the conversation is only added to and
 * stays in the provider's cache; at a move it changes from the first newly shortened result on.
 */
const shortenedUpTo = (replies: number): number => Math.max(0, Math.floor((replies - KEEP_WHOLE) / KEEP_WHOLE) * KEEP_WHOLE);

/** A result as its first line, or the result itself when that would lose nothing or lose a picture or a tab list. */
function shortened(result: ToolResult): ToolResult {
  const data = result.kind === 'ok' && isRecord(result.data) ? result.data : undefined;
  if (resultImages(result).length > 0 || data?.tabs !== undefined) return result;
  const lines = resultText(result).text.split('\n');
  if (lines.length <= 1) return result;
  const line = `${lines[0]} … (shortened; ${lines.length - 1} more lines)`;
  return result.kind === 'error' ? { kind: 'error', errorClass: result.errorClass, message: line.slice(result.errorClass.length + 2) } : { kind: 'ok', output: line };
}

/**
 * The items as the model reads them: a browser tool's result more than KEEP_WHOLE replies old is cut to its
 * first line, in batches (see shortenedUpTo), so a result once cut stays cut the same way. The session keeps
 * every result whole. A reply's sealed reasoning is bound to what came before it, so a reply with a result
 * before it that was cut after the reply was made goes through `unbind`, for a provider that must drop that reasoning.
 */
export function shortenOld(items: Item[], tools: Tool[], unbind?: (item: ItemOf<'reasoning'>) => Item): Item[] {
  const browser = new Set(tools.filter((tool) => tool.family === 'browser').map((tool) => tool.name));
  const calls = new Map<string, { reply: number; name: string }>();
  const replyAt: number[] = [];
  let replies = 0;
  let inReply = false;
  for (const [index, item] of items.entries()) {
    const model = item.kind === 'reasoning' || item.kind === 'tool_call' || (item.kind === 'message' && item.role === 'assistant');
    if (model && !inReply) replies++;
    inReply = model;
    replyAt[index] = replies;
    if (item.kind === 'tool_call') calls.set(item.id, { reply: replies, name: item.name });
  }
  const upTo = shortenedUpTo(replies);
  if (upTo === 0) return items;
  const cut: number[] = [];
  const out = items.map((item): Item => {
    if (item.kind !== 'tool_result') return item;
    const call = calls.get(item.callId);
    if (!call || call.reply > upTo || !browser.has(call.name)) return item;
    const result = shortened(item.result);
    if (result === item.result) return item;
    cut.push(call.reply);
    return { ...item, result };
  });
  if (!unbind || cut.length === 0) return out;
  return out.map((item, index) => {
    if (item.kind !== 'reasoning') return item;
    const reply = replyAt[index] ?? 0;
    const then = shortenedUpTo(reply - 1);
    return cut.some((r) => r > then && r < reply) ? unbind(item) : item;
  });
}

export type Price = Model['price'];
/** Token counts of one request. `input` includes `cached` and `written`. */
type Tokens = { input: number; output: number; cached?: number; written?: number };

/** `writeRate` is what a token written to the provider's cache costs, as a multiple of the input price, when the price has no `written`. */
export function usageOf(price: Price, tokens: Tokens, ms: number, writeRate = 1): Usage {
  const cached = tokens.cached ?? 0;
  const written = tokens.written ?? 0;
  const fresh = tokens.input - cached - written;
  const costUsd = (fresh * price.input + written * (price.written ?? price.input * writeRate) + cached * (price.cached ?? price.input) + tokens.output * price.output) / 1_000_000;
  return { input: tokens.input, output: tokens.output, ...(tokens.cached === undefined ? {} : { cached }), costUsd, ms };
}

export const countOf = (source: unknown, key: string): number => (isRecord(source) && typeof source[key] === 'number' ? source[key] : 0);

/** The text of a reply's messages, for callers that want only what the model said. */
const replyText = (reply: CompleteReply): string =>
  reply.items
    .filter((item): item is ItemOf<'message'> => item.kind === 'message')
    .map((item) => item.text)
    .join('\n');

/** Older items as plain text for the summarizer. Nothing is cut: the summarizer reads all of it. */
function transcript(items: Item[]): string {
  const lines: string[] = [];
  for (const item of items) {
    if (item.kind === 'message') lines.push(`${item.role === 'user' ? 'Person' : 'Agent'}: ${item.text}`);
    else if (item.kind === 'summary') lines.push(`Earlier summary: ${item.text}`);
    else if (item.kind === 'tool_call') lines.push(`Agent called ${item.name} ${JSON.stringify(item.args)} [${item.id}]`);
    else if (item.kind === 'tool_result') lines.push(`Result [${item.callId}]: ${resultText(item.result).text}`);
  }
  return lines.join('\n');
}

const COMPACT_INSTRUCTIONS = [
  'You are given the earlier part of a browser agent\'s work on a task. Write the summary the agent will continue from; it will not see the original.',
  'Keep, in plain words: what the person asked for and every later instruction or correction from them, in their own words where short;',
  'what has been done and what was found, with exact values (names, prices, dates, addresses of pages, element refs still in use);',
  'what failed and why, so it is not tried again; what is waiting on the person; and what remains to do.',
  'Leave out page text that no longer matters. Do not address the person and do not call tools.',
].join(' ');

/** Where the kept tail may start: at a person's message or the first item of a reply, never inside a reply or before a result. */
function cutAt(items: Item[], wanted: number): number {
  const startsTurn = (i: number): boolean => {
    const item = items[i];
    const before = items[i - 1];
    if (!item || item.kind === 'tool_result') return false;
    if (item.kind === 'summary' || (item.kind === 'message' && item.role === 'user')) return true;
    return !before || before.kind === 'tool_result' || before.kind === 'summary' || (before.kind === 'message' && before.role === 'user');
  };
  for (let i = Math.max(0, wanted); i > 0; i--) if (startsTurn(i)) return i;
  return 0;
}

/**
 * Summarizes all but the newest `keep` items into one summary item, using the model itself.
 * Returns the items unchanged when there is nothing older than the kept tail.
 */
export async function compactItems(model: Model, items: Item[], keep: number, now: () => number): Promise<Item[]> {
  const cut = cutAt(items, items.length - keep);
  if (cut === 0) return items;
  const reply = await model.complete({
    instructions: COMPACT_INSTRUCTIONS,
    items: [{ kind: 'message', role: 'user', text: transcript(items.slice(0, cut)), at: now() }],
    tools: [],
  });
  const text = replyText(reply).trim();
  if (!text) throw new Error(`${model.name}: the summary for compaction came back empty`);
  return [{ kind: 'summary', text, replaces: cut, at: now() }, ...items.slice(cut)];
}
