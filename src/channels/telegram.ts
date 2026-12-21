// Telegram Bot API channel: long polling in, sendMessage out, forum topics as task threads.
import { setTimeout as delay } from 'node:timers/promises';
import type { Channel, ChannelRef, Inbound } from '../contracts.ts';

/** sendMessage accepts 1-4096 characters of text. */
const LIMIT = 4096;

type TgMessage = {
  message_id: number;
  chat: { id: number };
  text?: string;
  message_thread_id?: number;
  is_topic_message?: boolean;
  reply_to_message?: { message_id: number };
};
type TgUpdate = { update_id: number; message?: TgMessage };
type TgResponse<T> =
  | { ok: true; result: T }
  | { ok: false; error_code: number; description: string; parameters?: { retry_after?: number } };

/** The Bot API answered and said no, as opposed to the request not getting through. */
class TelegramRefused extends Error {
  readonly code: number;
  readonly retryAfter: number | undefined;
  constructor(method: string, code: number, description: string, retryAfter?: number) {
    super(`Telegram ${method} refused (${code}): ${description}`);
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

export function createTelegramChannel(opts: {
  token: string;
  baseUrl?: string;
  allowedChatIds?: number[];
  pollTimeoutSeconds?: number;
}): Channel {
  const base = (opts.baseUrl ?? 'https://api.telegram.org').replace(/\/+$/, '');
  const pollTimeout = opts.pollTimeoutSeconds ?? 30;
  const allowed = opts.allowedChatIds;

  async function call<T>(method: string, params: Record<string, unknown>, signal: AbortSignal): Promise<T> {
    const res = await fetch(`${base}/bot${opts.token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params),
      signal,
    });
    const body = (await res.json()) as TgResponse<T>;
    if (!body.ok) throw new TelegramRefused(method, body.error_code, body.description, body.parameters?.retry_after);
    return body.result;
  }

  return {
    async run(onInbound, signal) {
      let offset: number | undefined;
      let failures = 0;
      while (!signal.aborted) {
        let updates: TgUpdate[];
        try {
          const timeout = AbortSignal.any([signal, AbortSignal.timeout((pollTimeout + 10) * 1000)]);
          updates = await call<TgUpdate[]>('getUpdates', { offset, timeout: pollTimeout, allowed_updates: ['message'] }, timeout);
          failures = 0;
        } catch (err) {
          if (signal.aborted) break;
          failures += 1;
          const wait =
            err instanceof TelegramRefused && err.retryAfter !== undefined
              ? err.retryAfter * 1000
              : Math.min(30_000, 250 * 2 ** (failures - 1));
          console.error(`Telegram poll failed (${failures} in a row), retrying in ${wait} ms:`, err instanceof Error ? err.message : err);
          await delay(wait, undefined, { signal }).catch(() => undefined);
          continue;
        }
        for (const update of updates) {
          if (signal.aborted) break;
          offset = update.update_id + 1;
          const inbound = toInbound(update);
          if (!inbound) continue;
          if (allowed && !allowed.includes(inbound.channel.chatId)) {
            console.warn(`Dropped a Telegram message from chat ${inbound.channel.chatId}, which is not in the allowed chats.`);
            continue;
          }
          try {
            await onInbound(inbound);
          } catch (err) {
            console.error(`Handling Telegram message ${inbound.messageId} failed:`, err);
          }
        }
      }
      // Confirm what was handled, so a restart does not deliver the same messages again.
      if (offset !== undefined) {
        await call('getUpdates', { offset, limit: 1, timeout: 0 }, AbortSignal.timeout(5000)).catch(() => undefined);
      }
    },

    async send(to, text, sendOpts) {
      let messageId = 0;
      for (const [i, chunk] of split(text).entries()) {
        const sent = await call<{ message_id: number }>(
          'sendMessage',
          {
            chat_id: to.chatId,
            text: chunk,
            ...(to.threadId === undefined ? {} : { message_thread_id: to.threadId }),
            ...(i > 0 || sendOpts?.replyTo === undefined
              ? {}
              : { reply_parameters: { message_id: sendOpts.replyTo, allow_sending_without_reply: true } }),
          },
          AbortSignal.timeout(30_000),
        );
        messageId = sent.message_id;
      }
      return { messageId };
    },

    async openThread(chatId, title) {
      try {
        const topic = await call<{ message_thread_id: number }>(
          'createForumTopic',
          { chat_id: chatId, name: title.slice(0, 128) },
          AbortSignal.timeout(30_000),
        );
        return topic.message_thread_id;
      } catch (err) {
        if (!(err instanceof TelegramRefused)) console.error(`Could not reach Telegram to open a topic in chat ${chatId}:`, err);
        return undefined;
      }
    },
  };
}

function toInbound(update: TgUpdate): Inbound | undefined {
  const message = update.message;
  if (!message || typeof message.text !== 'string') return undefined;
  const chatId = message.chat.id;
  const threadId = message.is_topic_message ? message.message_thread_id : undefined;
  const channel: ChannelRef = threadId === undefined ? { kind: 'telegram', chatId } : { kind: 'telegram', chatId, threadId };
  // Inside a topic, a message that is not a reply still points at the topic's first message.
  const replyTo = message.reply_to_message?.message_id;
  return {
    channel,
    messageId: message.message_id,
    text: message.text,
    ...(replyTo === undefined || replyTo === threadId ? {} : { replyToMessageId: replyTo }),
  };
}

/** Cuts text into pieces Telegram accepts, preferring a line break, then a space. */
function split(text: string): string[] {
  const pieces: string[] = [];
  let rest = text;
  while (rest.length > LIMIT) {
    const { end, skip } = cutPoint(rest);
    pieces.push(rest.slice(0, end));
    rest = rest.slice(end + skip);
  }
  pieces.push(rest);
  return pieces;
}

function cutPoint(text: string): { end: number; skip: number } {
  for (const separator of ['\n', ' ']) {
    const at = text.lastIndexOf(separator, LIMIT);
    if (at >= LIMIT / 2) return { end: at, skip: 1 };
  }
  const code = text.charCodeAt(LIMIT - 1);
  const splitsPair = code >= 0xd800 && code <= 0xdbff;
  return { end: splitsPair ? LIMIT - 1 : LIMIT, skip: 0 };
}
