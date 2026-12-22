import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createTelegramChannel } from '../src/channels/telegram.ts';
import type { Inbound } from '../src/contracts.ts';

const TOKEN = '123:secret';

type Call = { method: string; body: Record<string, unknown> };

/** A local stand-in for api.telegram.org that records every call. */
async function fakeBotApi(opts: { refuseTopics?: boolean; failPolls?: number } = {}) {
  const calls: Call[] = [];
  const updates: Record<string, unknown>[] = [];
  let wake: (() => void) | undefined;
  let nextMessageId = 500;
  let failPolls = opts.failPolls ?? 0;

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
    const match = /^\/bot([^/]+)\/(\w+)$/.exec(req.url ?? '');
    const reply = (status: number, payload: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (!match || match[1] !== TOKEN) return reply(401, { ok: false, error_code: 401, description: 'Unauthorized' });
    const method = match[2] ?? '';
    calls.push({ method, body });

    if (method === 'getUpdates') {
      if (failPolls > 0) {
        failPolls -= 1;
        return reply(502, { ok: false, error_code: 502, description: 'Bad Gateway' });
      }
      const offset = typeof body.offset === 'number' ? body.offset : 0;
      const ready = () => updates.filter((u) => (u.update_id as number) >= offset);
      if (ready().length === 0 && Number(body.timeout) > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, Number(body.timeout) * 1000);
          wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      }
      return reply(200, { ok: true, result: ready() });
    }
    if (method === 'sendMessage') return reply(200, { ok: true, result: { message_id: nextMessageId++, text: body.text } });
    if (method === 'createForumTopic') {
      if (opts.refuseTopics) return reply(400, { ok: false, error_code: 400, description: 'Bad Request: the chat is not a forum' });
      return reply(200, { ok: true, result: { message_thread_id: 42, name: body.name, icon_color: 0 } });
    }
    reply(404, { ok: false, error_code: 404, description: 'Not Found' });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    calls,
    push(update: Record<string, unknown>) {
      updates.push(update);
      wake?.();
    },
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function until(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

test('run delivers text messages from allowed chats, in order, and confirms them on stop', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const api = await fakeBotApi();
  t.after(() => api.close());
  const channel = createTelegramChannel({ token: TOKEN, baseUrl: api.baseUrl, allowed: (chatId) => chatId === 5, pollTimeoutSeconds: 1 });
  const got: Inbound[] = [];
  const abort = new AbortController();
  const running = channel.run(async (message) => {
    got.push(message);
  }, abort.signal);

  api.push({ update_id: 10, message: { message_id: 1, chat: { id: 5 }, text: 'find a laptop' } });
  api.push({ update_id: 11, message: { message_id: 2, chat: { id: 6 }, text: 'stranger' } });
  api.push({ update_id: 12, message: { message_id: 3, chat: { id: 5 }, photo: [] } });
  api.push({
    update_id: 13,
    message: { message_id: 4, chat: { id: 5 }, text: 'cheaper', message_thread_id: 9, is_topic_message: true, reply_to_message: { message_id: 300 } },
  });
  api.push({
    update_id: 14,
    message: { message_id: 5, chat: { id: 5 }, text: 'in the topic', message_thread_id: 9, is_topic_message: true, reply_to_message: { message_id: 9 } },
  });
  await until(() => got.length === 3, 'three messages');
  abort.abort();
  await running;

  assert.deepEqual(got, [
    { channel: { kind: 'telegram', chatId: 5 }, messageId: 1, text: 'find a laptop' },
    { channel: { kind: 'telegram', chatId: 5, threadId: 9 }, messageId: 4, text: 'cheaper', replyToMessageId: 300 },
    { channel: { kind: 'telegram', chatId: 5, threadId: 9 }, messageId: 5, text: 'in the topic' },
  ]);
  const polls = api.calls.filter((c) => c.method === 'getUpdates');
  assert.equal(polls[0]?.body.offset, undefined);
  assert.equal(polls.at(-1)?.body.offset, 15);
});

test('a failed poll backs off and retries without throwing out of run', async (t) => {
  const errors = t.mock.method(console, 'error', () => {});
  const api = await fakeBotApi({ failPolls: 2 });
  t.after(() => api.close());
  const channel = createTelegramChannel({ token: TOKEN, baseUrl: api.baseUrl, pollTimeoutSeconds: 1 });
  const got: string[] = [];
  const abort = new AbortController();
  const running = channel.run(async (message) => {
    got.push(message.text);
  }, abort.signal);
  api.push({ update_id: 1, message: { message_id: 1, chat: { id: 5 }, text: 'hello' } });
  await until(() => got.length === 1, 'the message after two failed polls');
  abort.abort();
  await running;
  assert.equal(errors.mock.callCount(), 2);
});

test('a handler that throws does not stop the next message', async (t) => {
  t.mock.method(console, 'error', () => {});
  const api = await fakeBotApi();
  t.after(() => api.close());
  const channel = createTelegramChannel({ token: TOKEN, baseUrl: api.baseUrl, pollTimeoutSeconds: 1 });
  const got: string[] = [];
  const abort = new AbortController();
  const running = channel.run(async (message) => {
    got.push(message.text);
    if (message.text === 'first') throw new Error('handler broke');
  }, abort.signal);
  api.push({ update_id: 1, message: { message_id: 1, chat: { id: 5 }, text: 'first' } });
  api.push({ update_id: 2, message: { message_id: 2, chat: { id: 5 }, text: 'second' } });
  await until(() => got.length === 2, 'both messages');
  abort.abort();
  await running;
  assert.deepEqual(got, ['first', 'second']);
});

test('send goes into the thread and replies to the given message', async (t) => {
  const api = await fakeBotApi();
  t.after(() => api.close());
  const channel = createTelegramChannel({ token: TOKEN, baseUrl: api.baseUrl });
  const { messageId } = await channel.send({ kind: 'telegram', chatId: 5, threadId: 9 }, 'Cheapest laptop\n$449', { replyTo: 12 });
  assert.equal(messageId, 500);
  assert.deepEqual(api.calls, [
    {
      method: 'sendMessage',
      body: {
        chat_id: 5,
        text: 'Cheapest laptop\n$449',
        message_thread_id: 9,
        reply_parameters: { message_id: 12, allow_sending_without_reply: true },
      },
    },
  ]);
});

test('a message over 4096 characters is split at line breaks and every piece is sent', async (t) => {
  const api = await fakeBotApi();
  t.after(() => api.close());
  const channel = createTelegramChannel({ token: TOKEN, baseUrl: api.baseUrl });
  const lines = Array.from({ length: 300 }, (_, i) => `line ${i} `.padEnd(40, 'x'));
  const text = lines.join('\n');
  const { messageId } = await channel.send({ kind: 'telegram', chatId: 5 }, text, { replyTo: 7 });

  const pieces = api.calls.map((c) => String(c.body.text));
  assert.ok(pieces.length >= Math.ceil(text.length / 4096));
  assert.ok(pieces.every((p) => p.length <= 4096));
  assert.ok(pieces.every((p) => p.split('\n').every((line) => line.length === 40)), 'no line is cut in two');
  assert.equal(pieces.join('\n'), text);
  assert.deepEqual(api.calls.map((c) => c.body.reply_parameters !== undefined), [true, ...Array(pieces.length - 1).fill(false)]);
  assert.equal(messageId, 500 + pieces.length - 1);
});

test('a long text without breaks is cut hard and never splits an emoji', async (t) => {
  const api = await fakeBotApi();
  t.after(() => api.close());
  const channel = createTelegramChannel({ token: TOKEN, baseUrl: api.baseUrl });
  const text = 'a'.repeat(4095) + '😀' + 'b'.repeat(10);
  await channel.send({ kind: 'telegram', chatId: 5 }, text);
  const pieces = api.calls.map((c) => String(c.body.text));
  assert.deepEqual(pieces, ['a'.repeat(4095), '😀' + 'b'.repeat(10)]);
});

test('openThread returns the new topic id, or undefined when Telegram refuses', async (t) => {
  const api = await fakeBotApi();
  const refusing = await fakeBotApi({ refuseTopics: true });
  t.after(() => Promise.all([api.close(), refusing.close()]));
  assert.equal(await createTelegramChannel({ token: TOKEN, baseUrl: api.baseUrl }).openThread(5, 'Cheapest laptop'), 42);
  assert.deepEqual(api.calls[0], { method: 'createForumTopic', body: { chat_id: 5, name: 'Cheapest laptop' } });
  assert.equal(await createTelegramChannel({ token: TOKEN, baseUrl: refusing.baseUrl }).openThread(5, 'Cheapest laptop'), undefined);
});
