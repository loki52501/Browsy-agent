// More than one person on one Browsy: who is served, who owns it, and that one person never reaches
// another's tasks or files. Memory and history across people are in memoryUser.test.ts, on both stores.
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGateway } from '../src/gateway.ts';
import { openStore } from '../src/store.ts';
import { openRoster, userCommand } from '../src/settings/users.ts';
import { coreRegistry } from '../src/tools/index.ts';
import type { Channel, ChannelRef, Inbound, ModelChoice, Role, SessionId, TaskControl, TaskId, ToolContext } from '../src/contracts.ts';

const DEFAULTS: Record<Role, ModelChoice> = { lead: { endpoint: 'anthropic', model: 'claude-big' }, judge: { endpoint: 'anthropic', model: 'claude-small' } };
const ROUTER = { endpoints: () => [{ name: 'anthropic', kind: 'anthropic' as const, contextTokens: 200_000 }] };
const OWNER = 100;
const ANA = 200;
const BEN = 300;

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'browsy-users-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

let messageIds = 1;
const from = (chatId: number, text: string, replyTo?: number): Inbound => ({
  channel: { kind: 'telegram', chatId },
  messageId: messageIds++,
  text,
  ...(replyTo === undefined ? {} : { replyToMessageId: replyTo }),
});

function gatewayFor(t: TestContext) {
  const store = openStore({ defaults: DEFAULTS });
  const sent: { to: ChannelRef; text: string; messageId: number }[] = [];
  let next = 1;
  const channel: Channel = {
    async run() {},
    async send(to, text) {
      sent.push({ to, text, messageId: next });
      return { messageId: next++ };
    },
    async openThread() {
      return undefined;
    },
  };
  const stopped: TaskId[] = [];
  const control: TaskControl = { start() {}, deliver() {}, stop: (id) => stopped.push(id) };
  const roster = openRoster({ file: join(tempDir(t), 'users.json'), envIds: [OWNER, ANA] });
  const gateway = createGateway({ store, channel, control, router: ROUTER, roster });
  t.after(() => gateway.dispose());
  const repliesTo = (chatId: number) => sent.filter((s) => s.to.chatId === chatId).map((s) => s.text);
  const addTask = (id: string, chatId: number, title: string) =>
    store.append({ type: 'task.created', taskId: id as TaskId, title, request: title, channel: { kind: 'telegram', chatId }, model: DEFAULTS.lead });
  return { store, gateway, sent, stopped, repliesTo, addTask, roster };
}

test('/tasks and /stop see only the sender\'s own tasks', async (t) => {
  const { gateway, stopped, repliesTo, addTask, store } = gatewayFor(t);
  addTask('ana-1', ANA, 'Ana: renew passport');
  addTask('owner-1', OWNER, 'Owner: book dentist');

  await gateway.handle(from(OWNER, '/tasks'));
  const list = repliesTo(OWNER).find((text) => text.startsWith('Open tasks:')) ?? '';
  assert.match(list, /book dentist/);
  assert.doesNotMatch(list, /passport/);

  // The owner's /stop 1 is the owner's first task, never Ana's.
  await gateway.handle(from(OWNER, '/stop 1'));
  assert.deepEqual(stopped, ['owner-1']);

  // Message ids count per chat, so the owner can reply to a message whose id is also one in Ana's chat: it is not hers.
  store.append({ type: 'channel.sent', taskId: 'ana-1' as TaskId, channel: { kind: 'telegram', chatId: ANA }, messageId: 77 });
  await gateway.handle(from(OWNER, '/stop', 77));
  assert.equal(stopped.includes('ana-1' as TaskId), false);
  await gateway.handle(from(ANA, '/stop', 77));
  assert.equal(stopped.at(-1), 'ana-1', 'from Ana, the same reply is hers');
});

test('read_file reads only the requesting person\'s files', async (t) => {
  const filesDir = tempDir(t);
  mkdirSync(join(filesDir, String(ANA)));
  mkdirSync(join(filesDir, String(BEN)));
  writeFileSync(join(filesDir, String(ANA), '1-ticket.txt'), 'Ana seat 12A');
  writeFileSync(join(filesDir, String(BEN), '1-ticket.txt'), 'Ben seat 30F');
  const readFile = coreRegistry({ filesDir }).get('read_file')!;
  const as = (chatId: number): ToolContext => ({ session: 's' as SessionId, path: '/root', level: 'orchestrator', signal: new AbortController().signal, chatId });
  const text = async (chatId: number, path: string) => {
    const result = await readFile.run({ path }, as(chatId));
    return result.kind === 'ok' ? result.output : `${result.kind}:${result.kind === 'error' ? result.errorClass : ''}`;
  };
  assert.match(await text(ANA, '1-ticket.txt'), /Ana seat 12A/);
  assert.match(await text(BEN, '1-ticket.txt'), /Ben seat 30F/);
  assert.equal(await text(ANA, join(filesDir, String(BEN), '1-ticket.txt')), 'error:not_allowed');
  assert.equal(await text(ANA, `../${BEN}/1-ticket.txt`), 'error:not_allowed');
});

test('the roster: env ids and the owner are served, added people are kept in a mode-600 file, removing keeps env ids', (t) => {
  const file = join(tempDir(t), 'settings', 'users.json');
  const roster = openRoster({ file, envIds: [OWNER, ANA] });
  assert.equal(roster.owner, OWNER);
  assert.equal(roster.allowed(BEN), false);
  assert.equal(roster.add(BEN, 'Ben'), 'added');
  assert.equal(roster.add(BEN), 'already');
  assert.equal(roster.add(ANA), 'already');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(openRoster({ file, envIds: [OWNER] }).allowed(BEN), true, 'a restart, or the script, reads the same file');
  assert.deepEqual(roster.list().map((u) => [u.chatId, u.from]), [[OWNER, 'env'], [ANA, 'env'], [BEN, 'added']]);

  assert.equal(roster.remove(ANA), 'in_env');
  assert.equal(roster.remove(BEN), 'removed');
  assert.equal(roster.remove(BEN), 'absent');
  assert.equal(roster.allowed(BEN), false);

  const set = openRoster({ file, envIds: [ANA], ownerId: OWNER });
  assert.equal(set.owner, OWNER, 'BROWSY_OWNER_CHAT_ID wins over the first env id');
  assert.equal(set.allowed(OWNER), true);
  assert.equal(set.remove(OWNER), 'in_env');
});

test('/user and /users are the owner\'s alone; /model too', async (t) => {
  const { gateway, repliesTo, roster, store } = gatewayFor(t);
  assert.equal(userCommand(roster, ANA, `/user add ${BEN}`), undefined, 'not the owner: not a user command');
  assert.equal(roster.allowed(BEN), false);

  await gateway.handle(from(OWNER, `/user add ${BEN} Ben`));
  assert.match(repliesTo(OWNER).at(-1) ?? '', new RegExp(`Added ${BEN}`));
  assert.equal(roster.allowed(BEN), true);
  await gateway.handle(from(OWNER, '/users'));
  assert.match(repliesTo(OWNER).at(-1) ?? '', new RegExp(`${OWNER} \\(owner\\)[\\s\\S]*${BEN} Ben`));
  await gateway.handle(from(OWNER, '/user add twelve'));
  assert.match(repliesTo(OWNER).at(-1) ?? '', /^Usage: \/user add/);
  await gateway.handle(from(OWNER, `/user remove ${BEN}`));
  assert.equal(roster.allowed(BEN), false);

  await gateway.handle(from(ANA, `/user add ${BEN}`));
  assert.match(repliesTo(ANA).at(-1) ?? '', /Unknown command \/user/);
  assert.equal(roster.allowed(BEN), false);

  await gateway.handle(from(ANA, '/model lead anthropic:claude-other'));
  assert.match(repliesTo(ANA).at(-1) ?? '', /Only the owner/);
  assert.equal(store.state().models.lead.model, 'claude-big');
  await gateway.handle(from(OWNER, '/model lead anthropic:claude-other'));
  assert.equal(store.state().models.lead.model, 'claude-other');
});
