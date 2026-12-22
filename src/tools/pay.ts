// The worker's one tool for paying at a checkout, with a temporary card from the person's Stripe Link
// wallet (through Notte). The agent calls it with the total, the currency, the merchant and the button
// that pays, and waits. Inside:
//   1. the wallet is connected (once): the person gets the connection link and the tool waits;
//   2. the payment is requested for this browser session: the person gets the approval link for that
//      exact amount and merchant, and the tool waits until Notte says the card is ready (or it is declined);
//   3. Notte fills the card fields from the session's vault, so the agent never sees the card;
//   4. the tool presses the pay button once. The person's approval in Link is their yes to this payment.
// The links go to the person's own chat only (ctx.tellPerson), never into the event log or spans.
// When the card cannot be put into the checkout, the page is handed to the person with a live link.
import { createHash } from 'node:crypto';
import type { Payments, PaymentState, Tool, ToolContext, ToolResult } from '../contracts.ts';
import { forgetPage } from './browser.ts';
import { actionIdOf } from './gate.ts';
import { mismatch, obj, str } from './schema.ts';

export const PAY_TOOL = 'pay';
const INPUTS = obj(
  {
    amount: str('The total to pay, exactly as the checkout shows it, with its decimals: "9644.00".'),
    currency: str('Its currency as three letters: inr, usd, eur.'),
    merchant: str('Who is paid, as the checkout names it: "Cleartrip".'),
    pay_button: str('The ref of the button that pays, such as e42.'),
  },
  ['amount', 'currency', 'merchant', 'pay_button'],
);

/** How long the tool waits for the person to connect the wallet or approve, and how often it asks Notte. */
const WAIT_MS = 15 * 60_000;
const POLL_MS = 3000;
const FAILED = new Set(['declined', 'expired', 'failed', 'closed']);
const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => (clearTimeout(t), reject(signal.reason)), { once: true });
  });
const fail = (errorClass: string, message: string): ToolResult => ({ kind: 'error', errorClass, message });

/** `payer`: whose requests may pay. The Link wallet is one per Notte account, so the service lets only the owner's. Absent: any. */
export function payTools(opts: { pollMs?: number; waitMs?: number; payer?: (chatId: number | undefined) => boolean } = {}): Tool[] {
  const pollMs = opts.pollMs ?? POLL_MS;
  const waitMs = opts.waitMs ?? WAIT_MS;
  const check: Tool['check'] = (args) => {
    const problem = mismatch(INPUTS, args);
    if (problem) return { ok: false, message: problem };
    if (!/^\d+(\.\d{1,2})?$/.test(String(args.amount).replace(/,/g, ''))) return { ok: false, message: 'amount is a number with at most two decimals, such as 9644.00.' };
    if (!/^[a-z]{3}$/i.test(String(args.currency))) return { ok: false, message: 'currency is three letters, such as inr.' };
    return { ok: true };
  };

  /** Waits until `done` says so, asking Notte every few seconds; null when the wait ran out. */
  async function until<T>(ctx: ToolContext, look: () => Promise<T | undefined>): Promise<T | null> {
    for (const end = Date.now() + waitMs; Date.now() < end; ) {
      const got = await look();
      if (got !== undefined) return got;
      await sleep(pollMs, ctx.signal);
    }
    return null;
  }

  async function connected(payments: Payments, ctx: ToolContext): Promise<string | null> {
    let state = await payments.connection();
    if (state.status === 'connected') return null;
    if (state.status !== 'awaiting_connection') state = await payments.connect();
    if (!state.connectionUrl) return `Notte could not start connecting your Link wallet (${state.status}).`;
    await ctx.tellPerson!(
      `To pay, Browsy needs your Stripe Link wallet connected once (${payments.mode} mode). Open this link and allow it${state.phrase ? `; the phrase there should read "${state.phrase}"` : ''}: ${state.connectionUrl}\nI go on as soon as it is connected.`,
    );
    const ok = await until(ctx, async () => ((await payments.connection()).status === 'connected' ? true : undefined));
    return ok ? null : 'Your Link wallet was not connected within 15 minutes, so nothing was paid.';
  }

  const pay: Tool = {
    name: PAY_TOOL,
    description:
      'Pay at a checkout. Call it on the page with the final total, once everything else is filled in, and wait: the person approves this exact amount and merchant on their phone, and it then pays. It returns what the page shows after paying. Never type card details yourself.',
    inputs: INPUTS,
    family: 'browser',
    levels: ['worker'],
    scope: { kind: 'everywhere' },
    needsYes: false,
    answersLater: false,
    check,
    async run(args, ctx): Promise<ToolResult> {
      const checked = check(args, ctx);
      if (!checked.ok) return fail('bad_args', checked.message);
      const payments = ctx.browser?.payments;
      if (!ctx.browser || !payments || !ctx.tellPerson) return fail('cannot_pay', 'This browser cannot pay with a card the person approves. Ask the person how they want to pay.');
      if (opts.payer && !opts.payer(ctx.chatId)) return fail('cannot_pay', 'The payment wallet belongs to the owner of this Browsy, so it does not pay for this person. Hand the checkout over to them to pay themselves.');
      const amount = String(args.amount).replace(/,/g, '');
      const currency = String(args.currency).toLowerCase();
      const merchant = String(args.merchant).trim();
      const page = await ctx.browser.observe();
      if (!/^https:\/\//.test(page.url)) return fail('cannot_pay', `The checkout is not on an https page (${page.url}), so it is not paid.`);

      const notConnected = await connected(payments, ctx);
      if (notConnected) return fail('not_paid', notConnected);

      const host = new URL(page.url).host;
      const description = `Browsy pays ${amount} ${currency.toUpperCase()} to ${merchant} (${host}) for its owner, who approves this exact amount and merchant in Link before anything is charged. Checkout: ${page.url}`.padEnd(100, '.').slice(0, 4000);
      const idempotencyKey = createHash('sha256').update(`${ctx.session}|${amount}|${currency}|${page.url}`).digest('hex').slice(0, 40);
      let state: PaymentState = await payments.request({ amount, currency, merchantName: merchant, merchantUrl: page.url.split('#')[0]!, description, idempotencyKey });
      const sent = new Set<string>();
      const relay = async (s: PaymentState) => {
        for (const url of [s.approvalUrl, s.connectionUrl]) {
          if (!url || sent.has(url)) continue;
          sent.add(url);
          await ctx.tellPerson!(`Approve paying ${amount} ${currency.toUpperCase()} to ${merchant} in Link: ${url}\nBrowsy pays only after you approve, with a one-time card. If you do not want this, decline there.`);
        }
      };
      const ready = await until(ctx, async () => {
        await relay(state);
        if (state.status === 'ready') return state;
        if (FAILED.has(state.status)) return state;
        state = await payments.get(state.id);
        return undefined;
      });
      if (!ready) return fail('not_paid', 'The payment was not approved within 15 minutes, so nothing was paid.');
      if (ready.status !== 'ready') return fail('not_paid', `The payment was ${ready.status}${ready.errorCode ? ` (${ready.errorCode})` : ''}, so nothing was paid.`);

      // The approved one-time card goes into the checkout from the vault; the holder's name is often not asked.
      const filled = await Promise.all((['number', 'expiry', 'cvv'] as const).map(async (field) => [field, await payments.fillCard(field)] as const));
      await payments.fillCard('holder').catch(() => undefined);
      const missing = filled.filter(([, r]) => !r.ok).map(([field]) => field);
      if (missing.length > 0) {
        forgetPage(ctx.browser);
        return {
          kind: 'needs_you',
          reason: 'question',
          question: `You approved the payment, but I could not put the card into the checkout (${missing.join(', ')}). I sent you a live link to the browser: please pay there, then reply here.`,
          actionId: actionIdOf(PAY_TOOL, args),
        };
      }
      const pressed = await ctx.browser.act({ tool: 'click', ref: String(args.pay_button) });
      forgetPage(ctx.browser);
      if (!pressed.ok) return fail('not_paid', `The card is in the checkout, but the pay button could not be pressed (${pressed.message}). Nothing was submitted.`);
      await sleep(5000, ctx.signal);
      return { kind: 'ok', output: `pay: you approved ${amount} ${currency.toUpperCase()} to ${merchant} in Link, the card went in, and the pay button was pressed once. Read the page for the merchant's confirmation and order reference. Do not press it again.` };
    },
  };
  return [pay];
}
