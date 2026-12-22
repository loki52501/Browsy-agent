// Telegram Bot API channel: long polling in, sendMessage out, forum topics as task threads,
// and files the person sends saved to disk.
import { mkdir, writeFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Channel, ChannelRef, Inbound, ReceivedFile } from '../contracts.ts';

/** sendMessage accepts 1-4096 characters of text. */
const LIMIT = 4096;
/** getFile serves files up to 20 MB; a bot cannot download anything larger. */
const MAX_FILE_BYTES = 20 * 1024 * 1024;

type TgMessage = {
  message_id: number;
  chat: { id: number };
  text?: string;
  caption?: string;
  document?: { file_id: string; file_name?: string; mime_type?: string; file_size?: number };
  /** The same picture in several sizes. */
  photo?: { file_id: string; width: number; height: number; file_size?: number }[];
  message_thread_id?: number;
  is_topic_message?: boolean;
  reply_to_message?: { message_id: number };
};
type TgUpdate = { update_id: number; message?: TgMessage };
/** A file on a message, before it is downloaded. `name` is absent for a photo. */
type Attachment = { fileId: string; name?: string; mime: string; bytes?: number };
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

export type TelegramChannel = Channel & {
  /** Deletes a message of the chat (Bot API deleteMessage). Rejects when Telegram refuses. */
  deleteMessage(chatId: number, messageId: number): Promise<void>;
};

export function createTelegramChannel(opts: {
  token: string;
  baseUrl?: string;
  /** Whether a chat is served; a message from any other chat is dropped. Absent: every chat is. */
  allowed?: (chatId: number) => boolean;
  pollTimeoutSeconds?: number;
  /** Where files the person sends are saved, one folder per chat. Absent: files are not received. */
  filesDir?: string;
}): TelegramChannel {
  const base = (opts.baseUrl ?? 'https://api.telegram.org').replace(/\/+$/, '');
  const pollTimeout = opts.pollTimeoutSeconds ?? 30;
  const allowed = opts.allowed;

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

  /** Downloads through getFile and saves under `dir`. Errors never carry the address, which holds the token. */
  async function receive(attachment: Attachment, dir: string, inbound: Inbound, signal: AbortSignal): Promise<ReceivedFile> {
    if ((attachment.bytes ?? 0) > MAX_FILE_BYTES) throw new FileTooBig();
    const info = await call<{ file_path?: string }>('getFile', { file_id: attachment.fileId }, signal).catch((err: unknown) => {
      throw err instanceof TelegramRefused && /too big/i.test(err.message) ? new FileTooBig() : err;
    });
    if (!info.file_path) throw new Error('Telegram gave no download path for the file');
    const res = await fetch(`${base}/file/bot${opts.token}/${info.file_path}`, { signal }).catch(() => {
      throw new Error('The file download did not get through');
    });
    if (!res.ok) throw new Error(`Telegram refused the file download (${res.status})`);
    const content = Buffer.from(await res.arrayBuffer());
    const name = attachment.name ?? `photo${extname(info.file_path) || '.jpg'}`;
    const folder = resolve(dir, String(inbound.channel.chatId));
    await mkdir(folder, { recursive: true });
    // The message id keeps two files with one name apart, and a message delivered twice lands on the same path.
    const path = join(folder, `${inbound.messageId}-${safeFileName(name)}`);
    await writeFile(path, content);
    return { name, mime: attachment.mime, bytes: content.length, path };
  }

  const channel: TelegramChannel = {
    async deleteMessage(chatId, messageId) {
      await call('deleteMessage', { chat_id: chatId, message_id: messageId }, AbortSignal.timeout(30_000));
    },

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
          const attachment = opts.filesDir === undefined ? undefined : attachmentOf(update.message);
          let inbound = toInbound(update, attachment !== undefined);
          if (!inbound) continue;
          if (allowed && !allowed(inbound.channel.chatId)) {
            console.warn(`Dropped a Telegram message from chat ${inbound.channel.chatId}, which is not in the allowed chats.`);
            continue;
          }
          if (attachment && opts.filesDir !== undefined) {
            try {
              const file = await receive(attachment, opts.filesDir, inbound, AbortSignal.any([signal, AbortSignal.timeout(120_000)]));
              inbound = { ...inbound, file };
            } catch (err) {
              if (signal.aborted) {
                // Stopped mid-download: leave the message unconfirmed, so the next start receives it.
                offset = update.update_id;
                break;
              }
              const label = attachment.name ?? 'that photo';
              console.error(`Could not receive ${label} from Telegram message ${inbound.messageId}:`, err instanceof Error ? err.message : err);
              const why = err instanceof FileTooBig ? 'it is over 20 MB, the most a Telegram bot can download' : 'the download failed, so please send it again';
              await channel
                .send(inbound.channel, `I could not receive ${label}: ${why}.`, { replyTo: inbound.messageId })
                .catch(() => undefined);
              if (!inbound.text) continue;
            }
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
  return channel;
}

class FileTooBig extends Error {}

/** The document on a message, or the largest size of its photo. */
function attachmentOf(message: TgMessage | undefined): Attachment | undefined {
  const document = message?.document;
  if (document) {
    return {
      fileId: document.file_id,
      mime: document.mime_type ?? 'application/octet-stream',
      ...(document.file_name === undefined ? {} : { name: document.file_name.replace(/[\u0000-\u001f\u007f]/g, '') }),
      ...(document.file_size === undefined ? {} : { bytes: document.file_size }),
    };
  }
  const largest = message?.photo?.toSorted((a, b) => b.width * b.height - a.width * a.height)[0];
  if (!largest) return undefined;
  return { fileId: largest.file_id, mime: 'image/jpeg', ...(largest.file_size === undefined ? {} : { bytes: largest.file_size }) };
}

/** A name that stays inside its folder: only plain characters, so no path parts. */
function safeFileName(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]+/g, '_').slice(-100) || 'file';
}

/** A text message, or with `hasFile` a message whose words are the caption of its file. */
function toInbound(update: TgUpdate, hasFile: boolean): Inbound | undefined {
  const message = update.message;
  if (!message) return undefined;
  const text = message.text ?? (hasFile ? message.caption ?? '' : undefined);
  if (typeof text !== 'string') return undefined;
  const chatId = message.chat.id;
  const threadId = message.is_topic_message ? message.message_thread_id : undefined;
  const channel: ChannelRef = threadId === undefined ? { kind: 'telegram', chatId } : { kind: 'telegram', chatId, threadId };
  // Inside a topic, a message that is not a reply still points at the topic's first message.
  const replyTo = message.reply_to_message?.message_id;
  return {
    channel,
    messageId: message.message_id,
    text,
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
