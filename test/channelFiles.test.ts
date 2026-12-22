import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createTelegramChannel } from '../src/channels/telegram.ts';
import type { Inbound } from '../src/contracts.ts';

// Put together when the test runs, so this file holds nothing shaped like a real bot token.
const TOKEN = ['4242', 'made-up-for-this-test'].join(':');
const CHAT = 5;

type Call = { method: string; body: Record<string, unknown> };

/**
 * What the fake knows of a file id. No `content`: getFile answers, but the download address has
 * nothing behind it. `stalls`: the download is accepted and never answered.
 */
type FakeFile = { path: string; content?: Buffer; stalls?: boolean } | 'too big';

/** A local stand-in for api.telegram.org: updates, sendMessage, getFile and the file download address. */
async function fakeBotApi(files: Record<string, FakeFile>) {
  const calls: Call[] = [];
  const downloads: string[] = [];
  const updates: Record<string, unknown>[] = [];
  let wake: (() => void) | undefined;
  let nextMessageId = 500;

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const json = (status: number, payload: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    const url = req.url ?? '';

    if (req.method === 'GET' && url.startsWith(`/file/bot${TOKEN}/`)) {
      const path = url.slice(`/file/bot${TOKEN}/`.length);
      downloads.push(path);
      const file = Object.values(files).find((known) => known !== 'too big' && known.path === path);
      if (file && file !== 'too big' && file.stalls) return;
      if (!file || file === 'too big' || !file.content) return json(404, { ok: false, error_code: 404, description: 'Not Found' });
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      return res.end(file.content);
    }

    const match = /^\/bot([^/]+)\/(\w+)$/.exec(url);
    if (!match || match[1] !== TOKEN) return json(401, { ok: false, error_code: 401, description: 'Unauthorized' });
    const method = match[2] ?? '';
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
    calls.push({ method, body });

    if (method === 'getUpdates') {
      const offset = typeof body.offset === 'number' ? body.offset : 0;
      const ready = () => updates.filter((u) => (u.update_id as number) >= offset);
      if (ready().length === 0 && Number(body.timeout) > 0) {
        await new Promise<void>((done) => {
          const timer = setTimeout(done, Number(body.timeout) * 1000);
          wake = () => {
            clearTimeout(timer);
            done();
          };
        });
      }
      return json(200, { ok: true, result: ready() });
    }
    if (method === 'sendMessage') return json(200, { ok: true, result: { message_id: nextMessageId++ } });
    if (method === 'getFile') {
      const file = files[String(body.file_id)];
      if (!file) return json(400, { ok: false, error_code: 400, description: 'Bad Request: invalid file_id' });
      if (file === 'too big') return json(400, { ok: false, error_code: 400, description: 'Bad Request: file is too big' });
      return json(200, { ok: true, result: { file_id: body.file_id, file_path: file.path } });
    }
    json(404, { ok: false, error_code: 404, description: 'Not Found' });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    calls,
    downloads,
    sent: () => calls.filter((c) => c.method === 'sendMessage').map((c) => c.body),
    asked: (method: string) => calls.filter((c) => c.method === method).map((c) => c.body),
    push(update: Record<string, unknown>) {
      updates.push(update);
      wake?.();
    },
    async close() {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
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

/** A running channel that saves files under a temporary folder, and the messages it delivered. */
async function listening(t: TestContext, files: Parameters<typeof fakeBotApi>[0], opts: { saveFiles?: boolean } = {}) {
  const api = await fakeBotApi(files);
  const filesDir = mkdtempSync(join(tmpdir(), 'browsy-files-'));
  const channel = createTelegramChannel({
    token: TOKEN,
    baseUrl: api.baseUrl,
    allowed: (chatId) => chatId === CHAT,
    pollTimeoutSeconds: 1,
    ...(opts.saveFiles === false ? {} : { filesDir }),
  });
  const got: Inbound[] = [];
  const abort = new AbortController();
  const running = channel.run(async (message) => {
    got.push(message);
  }, abort.signal);
  const stop = async (): Promise<void> => {
    abort.abort();
    await running;
  };
  t.after(async () => {
    await stop();
    await api.close();
    rmSync(filesDir, { recursive: true, force: true });
  });
  return { api, filesDir, got, stop };
}

const PDF = Buffer.from('%PDF-1.7 a small made-up document\n');
const LARGE_PHOTO = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8]);

test('a document is downloaded through getFile, saved under the chat folder, and passed on with its caption', async (t) => {
  const { api, filesDir, got } = await listening(t, { 'doc-1': { path: 'documents/file_7.pdf', content: PDF } });
  api.push({
    update_id: 1,
    message: {
      message_id: 31,
      chat: { id: CHAT },
      caption: 'Fill the visa form with this',
      document: { file_id: 'doc-1', file_name: 'passport scan.pdf', mime_type: 'application/pdf', file_size: PDF.length },
    },
  });
  await until(() => got.length === 1, 'the document message');

  const [message] = got;
  assert.equal(message?.text, 'Fill the visa form with this');
  assert.equal(message?.messageId, 31);
  const file = message?.file;
  assert.ok(file);
  assert.deepEqual({ name: file.name, mime: file.mime, bytes: file.bytes }, { name: 'passport scan.pdf', mime: 'application/pdf', bytes: PDF.length });
  assert.equal(dirname(file.path), resolve(filesDir, String(CHAT)));
  assert.deepEqual(readFileSync(file.path), PDF);
  assert.deepEqual(api.asked('getFile'), [{ file_id: 'doc-1' }]);
  assert.deepEqual(api.downloads, ['documents/file_7.pdf']);
});

test('a photo arrives in its largest size, even with no caption', async (t) => {
  const { api, got } = await listening(t, {
    'photo-small': { path: 'photos/file_1.jpg', content: Buffer.from('thumb') },
    'photo-large': { path: 'photos/file_3.jpg', content: LARGE_PHOTO },
  });
  api.push({
    update_id: 1,
    message: {
      message_id: 32,
      chat: { id: CHAT },
      message_thread_id: 9,
      is_topic_message: true,
      photo: [
        { file_id: 'photo-small', width: 90, height: 60 },
        { file_id: 'photo-large', width: 1280, height: 853 },
        { file_id: 'photo-medium', width: 320, height: 213 },
      ],
    },
  });
  await until(() => got.length === 1, 'the photo message');

  const [message] = got;
  assert.deepEqual(message?.channel, { kind: 'telegram', chatId: CHAT, threadId: 9 });
  assert.equal(message?.text, '');
  assert.deepEqual({ mime: message?.file?.mime, bytes: message?.file?.bytes }, { mime: 'image/jpeg', bytes: LARGE_PHOTO.length });
  assert.match(message?.file?.name ?? '', /\.jpg$/);
  assert.deepEqual(readFileSync(message?.file?.path ?? ''), LARGE_PHOTO);
  assert.deepEqual(api.asked('getFile'), [{ file_id: 'photo-large' }]);
});

test('two files with the same name are both kept', async (t) => {
  const { api, got } = await listening(t, {
    'doc-1': { path: 'documents/file_1.txt', content: Buffer.from('first') },
    'doc-2': { path: 'documents/file_2.txt', content: Buffer.from('second') },
  });
  api.push({ update_id: 1, message: { message_id: 41, chat: { id: CHAT }, document: { file_id: 'doc-1', file_name: 'notes.txt' } } });
  api.push({ update_id: 2, message: { message_id: 42, chat: { id: CHAT }, document: { file_id: 'doc-2', file_name: 'notes.txt' } } });
  await until(() => got.length === 2, 'both documents');

  assert.deepEqual(got.map((message) => readFileSync(message.file?.path ?? '', 'utf8')), ['first', 'second']);
  assert.equal(got[0]?.file?.mime, 'application/octet-stream', 'a document with no stated type is plain bytes');
});

test('a file name that tries to climb out of the folder is saved inside it', async (t) => {
  const { api, filesDir, got } = await listening(t, { 'doc-1': { path: 'documents/file_1.txt', content: Buffer.from('x') } });
  api.push({
    update_id: 1,
    message: { message_id: 51, chat: { id: CHAT }, document: { file_id: 'doc-1', file_name: '../../../outside/evil.sh' } },
  });
  await until(() => got.length === 1, 'the document');

  const folder = resolve(filesDir, String(CHAT));
  assert.equal(dirname(got[0]?.file?.path ?? ''), folder);
  assert.equal(readdirSync(folder).length, 1);
  assert.ok(!existsSync(resolve(filesDir, '..', 'outside')));
});

test('a file over 20 MB is not fetched: the person is told, and a caption still gets through', async (t) => {
  const errors = t.mock.method(console, 'error', () => {});
  const { api, got } = await listening(t, {});
  const tooBig = { file_id: 'huge', file_name: 'film.mkv', file_size: 20 * 1024 * 1024 + 1 };
  api.push({ update_id: 1, message: { message_id: 61, chat: { id: CHAT }, document: tooBig } });
  api.push({ update_id: 2, message: { message_id: 62, chat: { id: CHAT }, caption: 'what film is this?', document: tooBig } });
  api.push({ update_id: 3, message: { message_id: 63, chat: { id: CHAT }, text: 'never mind' } });
  await until(() => got.length === 2, 'the caption and the next message');

  assert.deepEqual(
    got.map(({ messageId, text, file }) => ({ messageId, text, file })),
    [
      { messageId: 62, text: 'what film is this?', file: undefined },
      { messageId: 63, text: 'never mind', file: undefined },
    ],
  );
  assert.deepEqual(api.asked('getFile'), []);
  const told = api.sent();
  assert.deepEqual(told.map((body) => (body.reply_parameters as { message_id: number }).message_id), [61, 62]);
  for (const body of told) assert.match(String(body.text), /film\.mkv.*20 MB/);
  assert.equal(errors.mock.callCount(), 2);
});

test('Telegram refusing a file as too big is reported the same way', async (t) => {
  t.mock.method(console, 'error', () => {});
  const { api, got } = await listening(t, { 'size-unknown': 'too big' });
  api.push({ update_id: 1, message: { message_id: 65, chat: { id: CHAT }, document: { file_id: 'size-unknown', file_name: 'backup.zip' } } });
  api.push({ update_id: 2, message: { message_id: 66, chat: { id: CHAT }, text: 'hello' } });
  await until(() => got.length === 1, 'the message after the refused file');

  assert.deepEqual(api.asked('getFile'), [{ file_id: 'size-unknown' }]);
  assert.match(String(api.sent()[0]?.text), /backup\.zip.*20 MB/);
});

test('a download that fails tells the person to send it again, logs no token, and the next file still arrives', async (t) => {
  const errors = t.mock.method(console, 'error', () => {});
  const { api, got } = await listening(t, {
    'doc-gone': { path: 'documents/expired.pdf' },
    'doc-ok': { path: 'documents/file_9.pdf', content: PDF },
  });
  api.push({ update_id: 1, message: { message_id: 71, chat: { id: CHAT }, document: { file_id: 'doc-gone', file_name: 'a.pdf' } } });
  api.push({ update_id: 2, message: { message_id: 72, chat: { id: CHAT }, document: { file_id: 'doc-ok', file_name: 'b.pdf' } } });
  await until(() => got.length === 1, 'the second document');

  assert.equal(got[0]?.messageId, 72);
  assert.deepEqual(readFileSync(got[0]?.file?.path ?? ''), PDF);
  assert.deepEqual(api.downloads, ['documents/expired.pdf', 'documents/file_9.pdf']);
  assert.equal(api.sent().length, 1);
  assert.equal((api.sent()[0]?.reply_parameters as { message_id: number }).message_id, 71);
  assert.match(String(api.sent()[0]?.text), /a\.pdf.*send it again/);
  const logged = errors.mock.calls.map((call) => call.arguments.map(String).join(' ')).join('\n');
  assert.match(logged, /a\.pdf/);
  assert.ok(!logged.includes(TOKEN), 'the log must not hold the bot token');
});

test('a file from a chat that is not allowed is never downloaded', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const { api, got } = await listening(t, { 'doc-1': { path: 'documents/file_1.pdf', content: PDF } });
  api.push({ update_id: 1, message: { message_id: 81, chat: { id: 999 }, caption: 'open this', document: { file_id: 'doc-1', file_name: 'x.pdf' } } });
  api.push({ update_id: 2, message: { message_id: 82, chat: { id: CHAT }, text: 'hello' } });
  await until(() => got.length === 1, 'the allowed message');

  assert.equal(got[0]?.messageId, 82);
  assert.deepEqual(api.asked('getFile'), []);
  assert.deepEqual(api.downloads, []);
});

test('with no folder to save into, the channel takes text only, as before', async (t) => {
  const { api, got } = await listening(t, { 'doc-1': { path: 'documents/file_1.pdf', content: PDF } }, { saveFiles: false });
  api.push({ update_id: 1, message: { message_id: 91, chat: { id: CHAT }, caption: 'open this', document: { file_id: 'doc-1', file_name: 'x.pdf' } } });
  api.push({ update_id: 2, message: { message_id: 92, chat: { id: CHAT }, text: 'hello' } });
  await until(() => got.length === 1, 'the text message');

  assert.deepEqual(got, [{ channel: { kind: 'telegram', chatId: CHAT }, messageId: 92, text: 'hello' }]);
  assert.deepEqual(api.asked('getFile'), []);
});

test('stopping in the middle of a download leaves that message for the next start', async (t) => {
  const { api, got, stop } = await listening(t, { 'doc-slow': { path: 'documents/slow.pdf', stalls: true } });
  api.push({ update_id: 40, message: { message_id: 95, chat: { id: CHAT }, text: 'before the file' } });
  api.push({ update_id: 41, message: { message_id: 96, chat: { id: CHAT }, document: { file_id: 'doc-slow', file_name: 'slow.pdf' } } });
  await until(() => api.downloads.length === 1, 'the download to begin');
  await stop();

  assert.deepEqual(got.map((message) => message.messageId), [95]);
  assert.equal(api.asked('getUpdates').at(-1)?.offset, 41, 'only the message before the file is confirmed');
  assert.deepEqual(api.sent(), [], 'a stop is not a failed download, so the person is told nothing');
});
