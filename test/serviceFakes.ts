// Fakes for running the whole service: a Bot API for one chat and a small JSON server for model providers.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

export const CHAT = 5;
/** Assembled at run time, so no file holds a literal shaped like a real bot token. */
export const botToken = (): string => [String(CHAT * 1000), ['not', 'a', 'real', 'token'].join('-')].join(':');

export type Json = Record<string, any>;
export async function serve(handle: (url: string, body: Json) => Promise<Json | undefined> | Json | undefined): Promise<{ base: string; close(): Promise<void> }> {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const reply = await handle(req.url ?? '', JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Json);
    res.writeHead(reply ? 200 : 404, { 'content-type': 'application/json' }).end(JSON.stringify(reply ?? { ok: false, error_code: 404, description: 'Not Found' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** api.telegram.org: long polling in, every message the bot sends kept in order, and the messages it deleted. */
export async function fakeTelegram() {
  const sent: string[] = [];
  /** Each sent message with its chat, in order. */
  const sentTo: { chat: number; text: string; messageId: number }[] = [];
  const deleted: { chat: number; messageId: number }[] = [];
  const control = { failDelete: false };
  const updates: Json[] = [];
  let wake: (() => void) | undefined;
  let confirmed = 0;
  const api = await serve(async (url, body) => {
    const method = /^\/bot[^/]+\/(\w+)$/.exec(url)?.[1];
    if (method === 'sendMessage') {
      const messageId = 900 + sent.push(String(body.text));
      sentTo.push({ chat: Number(body.chat_id), text: String(body.text), messageId });
      return { ok: true, result: { message_id: messageId } };
    }
    if (method === 'deleteMessage') {
      if (control.failDelete) return { ok: false, error_code: 400, description: "Bad Request: message can't be deleted" };
      deleted.push({ chat: Number(body.chat_id), messageId: Number(body.message_id) });
      return { ok: true, result: true };
    }
    if (method === 'createForumTopic') return { ok: false, error_code: 400, description: 'Bad Request: the chat is not a forum' };
    if (method !== 'getUpdates') return undefined;
    // As Telegram does: an offset confirms every update before it, and those are never sent again, to any poller.
    confirmed = Math.max(confirmed, Number(body.offset ?? 0));
    const ready = () => updates.filter((u) => u.update_id >= confirmed);
    if (ready().length === 0 && Number(body.timeout) > 0) await new Promise<void>((resolve) => (wake = resolve));
    return { ok: true, result: ready() };
  });
  return {
    ...api,
    sent,
    sentTo,
    deleted,
    control,
    /** A message from the person (of `chat`, CHAT by default); with replyTo, a reply to the bot's message of that id. Returns its message id. */
    say(text: string, replyTo?: number, chat = CHAT): number {
      const reply = replyTo === undefined ? {} : { reply_to_message: { message_id: replyTo, chat: { id: chat } } };
      const messageId = updates.length + 1;
      updates.push({ update_id: updates.length + 1, message: { message_id: messageId, chat: { id: chat }, text, ...reply } });
      wake?.();
      return messageId;
    },
    close: async () => {
      wake?.();
      await api.close();
    },
  };
}

export async function until(check: () => boolean, what: string, ms = 30_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
