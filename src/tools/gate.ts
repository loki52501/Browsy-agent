// The two stops no prompt can lift: paying, and typing a password. They are decided here, from facts
// read off the page before the action runs (a Touch), never from what the model says it is doing.
//
// How it is decided:
//   password  the action puts text into a field that is type=password, has a password autocomplete,
//             or is named like one; or into a frame of another site, whose fields cannot be read.
//   paying    the action puts text into a card field, or types or clicks in a payment provider's frame; or it presses a
//             control whose name takes money anywhere ("Pay 42.00", "Place order", "Buy now"); or it
//             presses a control with a go-ahead name ("Continue", "Confirm", "Book") on a page that
//             shows card fields or a payment frame.
// "Presses" covers a click, Enter or Space on a focused button, and Enter in a field of a form (which
// presses the form's submit button). A click is judged by what it would land on as well as what was meant.
import { createHash } from 'node:crypto';
import type { StopReason } from '../contracts.ts';
import type { ElementFacts, FieldFacts, Touch } from '../browser/page.ts';

/** What an action does to the thing it reaches. */
export type Intent = { enters?: boolean; presses?: boolean; submits?: boolean };

export type Stop = { reason: StopReason; what: string };

const isPassword = (field: FieldFacts): boolean =>
  field.type === 'password' || /\b(current|new)-password\b/.test(field.autocomplete) || /pass(word|code|phrase)|\bpwd\b/i.test(field.hints);

const isCard = (field: FieldFacts): boolean =>
  /\bcc-(number|csc|exp|exp-month|exp-year)\b/.test(field.autocomplete) ||
  /card.{0,3}(number|num\b|no\b)|\bcc.?num|\bcvv\b|\bcvc\b|\bcsc\b|security code|expir|\bmm ?\/ ?yy/i.test(field.hints);

const PAY_FRAME = /stripe|braintree|adyen|paypal|razorpay|worldpay|squareup|klarna|juspay|cashfree|paytm|payu\b|securepay|payment|card.?(number|field|form|element)|\bcvv\b|\bcvc\b/i;

/** A control with one of these names takes the money wherever it is. */
const PAYS_ANYWHERE = [
  /\bpay\b/,
  /\b(place|submit|complete|confirm|finish|finali[sz]e) (your |my |the |this )?(order|purchase|payment)\b/,
  /\b(make|authori[sz]e) (a |the |your )?payment\b/,
  /\bbuy (it )?now\b/,
  /^purchase( now)?$/,
];
/** These names take the money only where the page shows card fields or a payment frame. */
const PAYS_ON_A_PAYMENT_PAGE = /\b(buy|purchase|order|book|reserve|subscribe|donate|continue|confirm|submit|proceed|complete|finish|check ?out|next|done|upgrade|join|start)\b/;

/**
 * These move to the checkout (or to its payment step) and take no money, even on a page with a payment
 * frame: only the final payment needs the person's yes. A name that also pays anywhere still stops.
 */
const GOES_TO_CHECKOUT = /^((continue|proceed|go|skip|move|no skip)( on)? to (the )?(secure )?(checkout|payment|cart|basket|bag)|(view|go to) (cart|basket|bag)|(secure )?check ?out( now)?)$/;

/** Roles that are chosen or filled, not pressed: picking "Pay later" from a list is not paying. */
const NOT_PRESSED = new Set(['textbox', 'searchbox', 'combobox', 'checkbox', 'radio', 'option', 'switch', 'slider', 'tab']);

const plain = (name: string): string => name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

const showsPayment = (touch: Touch): boolean => touch.fields.some(isCard) || touch.frames.some((frame) => PAY_FRAME.test(frame));
const paysAnywhere = (name: string): boolean => PAYS_ANYWHERE.some((pattern) => pattern.test(plain(name)));

function pressPays(element: ElementFacts, onPaymentPage: boolean): boolean {
  if (NOT_PRESSED.has(element.role)) return false;
  // Text that is not a control counts only when it is short enough to be a button's face.
  if (!element.role && element.name.length > 30) return false;
  if (paysAnywhere(element.name)) return true;
  return onPaymentPage && !GOES_TO_CHECKOUT.test(plain(element.name)) && PAYS_ON_A_PAYMENT_PAGE.test(plain(element.name));
}

const describe = (element: ElementFacts): string => `${element.role || element.tag} "${element.name}"`;

/** Why this action must wait for the person, or undefined when it may run. */
export function stopFor(intent: Intent, touch: Touch): Stop | undefined {
  const target = touch.target;
  const payFrame = target?.frame !== undefined && PAY_FRAME.test(target.frame);
  if (intent.enters && target) {
    if (target.field && isPassword(target.field)) return { reason: 'password', what: `type into the password field "${target.name}"` };
    if ((target.field && isCard(target.field)) || payFrame) return { reason: 'paying', what: `type into the card field "${target.name || target.frame || ''}"` };
    // A frame of another site cannot be read from the page, so what the text goes into is unknown.
    if (target.frame !== undefined) return { reason: 'password', what: 'type into a frame from another site whose fields cannot be read, which may be a password field' };
  }
  if (intent.presses && payFrame) return { reason: 'paying', what: 'press inside a payment frame' };
  const onPaymentPage = showsPayment(touch);
  const pressed = [...(intent.presses ? [touch.cover, target] : []), ...(intent.submits ? [touch.submit] : [])];
  for (const element of pressed) {
    if (element && pressPays(element, onPaymentPage)) return { reason: 'paying', what: `press ${describe(element)}` };
  }
  // Enter in a field of a payment page, with no submit button to judge, may send the form.
  if (intent.submits && onPaymentPage && target?.field && !touch.submit) return { reason: 'paying', what: `press Enter in "${target.name}" on a payment page` };
  return undefined;
}

const WRITES = /\.value\s*=(?!=)|\.checked\s*=(?!=)|insertText|execCommand|setRangeText|setAttribute\s*\(\s*['"`]value/;
const ACTS = /\.click\s*\(|submit\s*\(|dispatchEvent|\.focus\s*\(|fetch\s*\(|XMLHttpRequest|sendBeacon|WebSocket|location\b[^;\n]*=(?!=)|\.assign\s*\(|\.open\s*\(/i;

/**
 * The same stops for a code action. Code that only reads always runs. Code that writes to a field on a
 * page with a password field, or that acts at all on a page that shows a payment or a pay button, waits.
 * This reads the code's text, so it is a tripwire for the plain way round a stop, not a proof.
 */
export function stopForCode(code: string, touch: Touch): Stop | undefined {
  const writes = WRITES.test(code);
  if (!writes && !ACTS.test(code)) return undefined;
  if (writes && touch.fields.some(isPassword)) return { reason: 'password', what: 'run code that fills a field on a page with a password field' };
  if (showsPayment(touch) || touch.controls.some(paysAnywhere)) return { reason: 'paying', what: 'run code that acts on a page with a pay button or card fields' };
  return undefined;
}

/** The name of one exact action on one page. The same call on the same page always gets the same id. */
export function actionIdOf(action: string, args: unknown, touch?: Touch): string {
  let where = '';
  if (touch) {
    const url = new URL(touch.url);
    where = `${url.origin}${url.pathname} ${touch.target?.name ?? ''} ${touch.cover?.name ?? ''}`;
  }
  return createHash('sha256').update(JSON.stringify([action, args, where])).digest('hex').slice(0, 16);
}

export function questionFor(stop: Stop, host: string): string {
  const on = host ? ` on ${host}` : '';
  if (stop.reason === 'password') return `I am about to ${stop.what}${on}. Typing a password needs your yes. Shall I, or will you type it yourself?`;
  if (stop.reason === 'paying') return `I am about to ${stop.what}${on}. That looks like paying. Shall I go ahead?`;
  return `Shall I ${stop.what}${on}?`;
}
