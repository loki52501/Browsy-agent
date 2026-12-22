// Paying: the pay tool connects the person's Link wallet (once), sends them the approval link for the
// exact amount and merchant, waits until the card is ready, has Notte fill it from the vault, and
// presses pay once. Declined pays nothing; a card that cannot go in is handed to the person.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { notteSessionApi } from '../src/browser/notte.ts';
import type { Action, BrowserSession, Payments, PaymentState, SessionId, ToolContext } from '../src/contracts.ts';
import { payTools } from '../src/tools/pay.ts';

const [pay] = payTools({ pollMs: 5, waitMs: 2000 });
const ARGS = { amount: '9,644.00', currency: 'INR', merchant: 'Cleartrip', pay_button: 'e42' };
// Built when the test runs, so no link-shaped literal is in the repo.
const APPROVE = ['https://', 'link.test/approve/', 'ab12'].join('');
const CONNECT = ['https://', 'link.test/connect/', 'cd34'].join('');

function fakes(opts: { statuses?: string[]; connected?: boolean; fill?: (field: string) => boolean; url?: string } = {}) {
  const told: string[] = [];
  const clicks: string[] = [];
  const fills: string[] = [];
  const requests: unknown[] = [];
  let polls = 0;
  let connectionPolls = 0;
  const statuses = opts.statuses ?? ['creating', 'awaiting_approval', 'approved', 'ready'];
  const state = (n: number): PaymentState => ({ id: 'pay-1', status: statuses[Math.min(n, statuses.length - 1)]!, approvalUrl: n >= 1 ? APPROVE : null, connectionUrl: null, errorCode: null });
  const payments: Payments = {
    mode: 'test',
    connection: async () => ({ status: opts.connected === false && connectionPolls++ < 2 ? 'not_connected' : 'connected', connectionUrl: null, phrase: null }),
    connect: async () => ({ status: 'awaiting_connection', connectionUrl: CONNECT, phrase: 'blue fox' }),
    request: async (p) => (requests.push(p), state(0)),
    get: async () => state(++polls),
    fillCard: async (field) => (fills.push(field), { ok: opts.fill ? opts.fill(field) : true, message: 'filled' }),
  };
  const browser = {
    payments,
    async observe() {
      return { url: opts.url ?? 'https://www.cleartrip.com/flights/itinerary/1/info', title: 'Pay', text: 'Total ₹9,644', elements: [], fp: 'a', tabCount: 1, scrollY: 0 };
    },
    async act(action: Action) {
      if (action.tool === 'click') clicks.push(action.ref);
      return { ok: true } as const;
    },
    async close() {},
  } as unknown as BrowserSession;
  const ctx: ToolContext = { session: 's-1' as SessionId, path: '/w', level: 'worker', signal: new AbortController().signal, browser, tellPerson: async (text) => void told.push(text) };
  return { ctx, told, clicks, fills, requests };
}

test('pay: connects the wallet, sends the approval link, waits for the card, fills it from the vault, presses pay once', { timeout: 20_000 }, async () => {
  const f = fakes({ connected: false });
  const result = await pay!.run(ARGS, f.ctx);
  assert.equal(result.kind, 'ok', result.kind === 'error' ? result.message : '');
  assert.match(result.kind === 'ok' ? result.output : '', /approved 9644\.00 INR to Cleartrip in Link.*pressed once.*Do not press it again/);
  assert.equal(f.told.length, 2);
  assert.match(f.told[0]!, /Stripe Link wallet connected once \(test mode\).*"blue fox"/s);
  assert.ok(f.told[0]!.includes(CONNECT));
  assert.match(f.told[1]!, /^Approve paying 9644\.00 INR to Cleartrip in Link: /);
  assert.ok(f.told[1]!.includes(APPROVE));
  assert.deepEqual(f.fills.sort(), ['cvv', 'expiry', 'holder', 'number']);
  assert.deepEqual(f.clicks, ['e42'], 'pressed once, the button the agent named');
  const [req] = f.requests as Array<{ amount: string; currency: string; merchantUrl: string; description: string; idempotencyKey: string }>;
  assert.deepEqual([req?.amount, req?.currency, req?.merchantUrl], ['9644.00', 'inr', 'https://www.cleartrip.com/flights/itinerary/1/info']);
  assert.ok(req!.description.length >= 100 && req!.description.length <= 4000);
  assert.match(req!.idempotencyKey, /^[0-9a-f]{40}$/);
  assert.doesNotMatch(pay!.description, /notte|stripe|vault|placeholder/i, 'the agent is not told how it works');
});

test('pay: declined pays nothing; a card that cannot go in is handed to the person; not https is refused', { timeout: 20_000 }, async () => {
  const declined = fakes({ statuses: ['creating', 'awaiting_approval', 'declined'] });
  const no = await declined.ctx.browser!.observe() && (await pay!.run(ARGS, declined.ctx));
  assert.match(no.kind === 'error' ? `${no.errorClass}: ${no.message}` : '', /^not_paid: The payment was declined, so nothing was paid\./);
  assert.deepEqual([declined.fills, declined.clicks], [[], []]);

  const stuck = fakes({ fill: (field) => field !== 'cvv' });
  const handed = await pay!.run(ARGS, stuck.ctx);
  assert.equal(handed.kind, 'needs_you');
  assert.match(handed.kind === 'needs_you' ? handed.question : '', /could not put the card into the checkout \(cvv\).*live link/);
  assert.deepEqual(stuck.clicks, [], 'nothing was submitted');

  const http = fakes({ url: 'http://shop.test/pay' });
  assert.match(((await pay!.run(ARGS, http.ctx)) as { message?: string }).message ?? '', /not on an https page/);
  assert.match(String((pay!.check({ ...ARGS, amount: 'about 9k' }, {} as never) as { message?: string }).message), /at most two decimals/);
});

test('pay: the one wallet pays only for the chats the service names, and asks nothing of anyone else', { timeout: 20_000 }, async () => {
  const [ownerOnly] = payTools({ pollMs: 5, waitMs: 2000, payer: (chatId) => chatId === 1 });
  const other = fakes();
  const refused = await ownerOnly!.run(ARGS, { ...other.ctx, chatId: 2 });
  assert.match(refused.kind === 'error' ? `${refused.errorClass}: ${refused.message}` : '', /^cannot_pay: The payment wallet belongs to the owner/);
  assert.deepEqual([other.told, other.requests, other.clicks], [[], [], []], 'no link, no payment request, no click');
  const owner = fakes();
  assert.equal((await ownerOnly!.run(ARGS, { ...owner.ctx, chatId: 1 })).kind, 'ok');
});

test("Notte's payments API: test mode, the idempotency key, and the card filled with the vault's placeholders", async (t) => {
  const seen: Array<{ url: string; headers: Record<string, unknown>; body: unknown }> = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    seen.push({ url: req.url ?? '', headers: req.headers, body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null });
    const reply = (v: unknown) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(v));
    if (req.url?.startsWith('/payments/connection')) return reply({ status: 'connected' });
    if (req.url === '/sessions/s-1/payments') return reply({ id: 'pay-1', status: 'creating' });
    if (req.url === '/payments/pay-1') return reply({ id: 'pay-1', status: 'awaiting_approval', approval_url: APPROVE });
    if (req.url === '/sessions/s-1/page/execute') return reply({ success: true, action_executed: true, message: 'ok' });
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { payments } = notteSessionApi({ apiKey: 'k', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, sessionId: 's-1' });
  assert.equal((await payments.connection()).status, 'connected');
  await payments.request({ amount: '9644.00', currency: 'inr', merchantName: 'Cleartrip', merchantUrl: 'https://www.cleartrip.com/', description: 'x'.repeat(100), idempotencyKey: 'key-1' });
  assert.deepEqual((await payments.get('pay-1')).approvalUrl, APPROVE);
  for (const field of ['number', 'holder', 'expiry', 'cvv'] as const) assert.equal((await payments.fillCard(field)).ok, true);
  const create = seen.find((s) => s.url === '/sessions/s-1/payments')!;
  assert.equal(create.headers['idempotency-key'], 'key-1');
  assert.deepEqual(create.body, { amount: '9644.00', currency: 'inr', merchant_url: 'https://www.cleartrip.com/', merchant_name: 'Cleartrip', description: 'x'.repeat(100), mode: 'test' });
  assert.ok(seen.some((s) => s.url === '/payments/connection?mode=test'));
  assert.deepEqual(
    seen.filter((s) => s.url.endsWith('/page/execute')).map((s) => s.body),
    [
      { type: 'fill', selector: 'input[autocomplete="cc-number"]', value: '4242 4242 4242 4242' },
      { type: 'fill', selector: 'input[autocomplete="cc-name"]', value: 'John Doe' },
      { type: 'fill', selector: 'input[autocomplete="cc-exp"]', value: '[CardExpirationPlaceholder]' },
      { type: 'fill', selector: 'input[autocomplete="cc-csc"]', value: '[CardCVVPlaceholder]' },
    ],
  );
});
