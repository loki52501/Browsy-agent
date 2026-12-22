// Old browser results go to the model as their first line, in batches of five replies, so the cached
// prefix only moves once every five replies and a cut result stays cut the same way.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Item } from '../src/contracts.ts';
import { ClaudeModel } from '../src/models/claudeModel.ts';
import { ChatModel } from '../src/models/chatModel.ts';
import { sealReply } from '../src/models/items.ts';
import { called, fakeKey, fakeProvider, person, result, tool } from './modelFake.ts';

let fake: Awaited<ReturnType<typeof fakeProvider>>;
before(async () => {
  fake = await fakeProvider();
});
after(() => fake.close());

const tools = [tool('navigate'), tool('remember', 'you', { note: { type: 'string' } })];
const said = { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 1 } };

/** `n` replies by Claude, each with thinking, a navigate and a remember call, each answered with three lines. */
function history(n: number): Item[] {
  const items: Item[] = [person('Find kettles')];
  for (let r = 1; r <= n; r++) {
    items.push(
      sealReply('anthropic', [
        { type: 'thinking', thinking: `think ${r}`, signature: `sig-${r}` },
        { type: 'tool_use', id: `nav${r}`, name: 'navigate', toolset_name: 'browser', input: { url: `https://shop.test/${r}` } },
        { type: 'tool_use', id: `rem${r}`, name: 'remember', input: { note: `note ${r}` } },
      ], 0),
      called(`nav${r}`, 'navigate', { url: `https://shop.test/${r}` }),
      called(`rem${r}`, 'remember', { note: `note ${r}` }),
      result(`nav${r}`, `navigate ${r}: ok.\nNow at https://shop.test/${r}\npage text ${r}`),
      result(`rem${r}`, `remembered ${r}\nsecond line ${r}`),
    );
  }
  return items;
}

async function sent(n: number): Promise<any[]> {
  fake.reply(said);
  const model = new ClaudeModel({ apiKey: fakeKey(), baseUrl: fake.base, model: 'claude-opus-5-5' });
  const items = history(n);
  const before = JSON.stringify(items);
  await model.complete({ instructions: 'Shop.', items, tools });
  assert.equal(JSON.stringify(items), before, 'the session\'s items are left whole');
  return fake.seen[0]!.body.messages;
}

const navResult = (messages: any[], r: number): string => {
  const content = messages.flatMap((m) => (m.role === 'user' ? m.content : [])).find((b: any) => b.tool_use_id === `nav${r}`).content;
  return Array.isArray(content) ? content.map((c: any) => c.text ?? '').join('') : content;
};
const remResult = (messages: any[], r: number): string => messages.flatMap((m) => (m.role === 'user' ? m.content : [])).find((b: any) => b.tool_use_id === `rem${r}`).content;
const thinks = (messages: any[], r: number): boolean =>
  messages.some((m) => m.role === 'assistant' && m.content.some((b: any) => b.type === 'thinking' && b.signature === `sig-${r}`));

test('a browser result more than five replies old goes as its first line; other results and the newest five stay whole', async () => {
  const four = await sent(9);
  for (let r = 1; r <= 9; r++) assert.match(navResult(four, r), /page text/, `nothing is cut before the tenth reply (reply ${r})`);

  const ten = await sent(10);
  for (let r = 1; r <= 5; r++) assert.equal(navResult(ten, r), `navigate ${r}: ok. … (shortened; 2 more lines)`);
  for (let r = 6; r <= 10; r++) assert.match(navResult(ten, r), /page text/);
  for (let r = 1; r <= 10; r++) assert.equal(remResult(ten, r), `remembered ${r}\nsecond line ${r}`, 'a result that is not a page report stays whole');
});

test('the prefix sent only grows between batches, and a batch changes it from the first newly cut result on', async () => {
  const runs = new Map<number, any[]>();
  for (let n = 9; n <= 16; n++) runs.set(n, await sent(n));
  const firstDiff = (a: any[], b: any[]): number => a.findIndex((m, i) => JSON.stringify(m) !== JSON.stringify(b[i]));
  for (const n of [10, 11, 12, 13, 15]) {
    assert.equal(firstDiff(runs.get(n)!, runs.get(n + 1)!), -1, `request ${n} is a prefix of request ${n + 1}`);
  }
  // Messages: the person, then per reply an assistant message and a user message with its results.
  assert.equal(firstDiff(runs.get(9)!, runs.get(10)!), 2, 'from the results of reply 1');
  assert.equal(firstDiff(runs.get(14)!, runs.get(15)!), 2 * 6, 'from the results of reply 6');
});

test('a reply keeps its thinking while everything before it is as it was when it was written; it loses it once a result before it is cut', async () => {
  const ten = await sent(10);
  assert.ok(thinks(ten, 1), 'reply 1 has no result before it');
  for (let r = 2; r <= 10; r++) assert.ok(!thinks(ten, r), `reply ${r} came after results now cut`);
  const fourteen = await sent(14);
  for (let r = 11; r <= 14; r++) assert.ok(thinks(fourteen, r), `reply ${r} was written with replies 1 to 5 already cut`);
  const fifteen = await sent(15);
  for (let r = 11; r <= 15; r++) assert.ok(!thinks(fifteen, r), `reply ${r} came before results 6 to 10 were cut`);
});

test('a chat model gets the same cut', async () => {
  const seen: any[] = [];
  const endpoint = { name: 'e', kind: 'openai' as const, contextTokens: 100_000, complete: async (_model: string, req: any) => (seen.push(req), { text: 'ok', calls: [], usage: { input: 1, output: 1 }, stop: 'end' as const }) };
  await new ChatModel({ endpoint, model: 'm', price: { input: 1, output: 1 } }).complete({ instructions: '', items: history(10), tools });
  const tool = (id: string) => seen[0].messages.find((m: any) => m.role === 'tool' && m.callId === id).text;
  assert.equal(tool('nav1'), 'navigate 1: ok. … (shortened; 2 more lines)');
  assert.match(tool('nav6'), /page text 6/);
});
