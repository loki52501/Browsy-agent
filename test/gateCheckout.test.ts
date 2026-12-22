// Going to the checkout takes no money; only the final payment stops for the person's yes.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stopFor } from '../src/tools/gate.ts';
import type { Touch } from '../src/browser/inpage.ts';

const button = (name: string) => ({ tag: 'button', role: 'button', name });
// A page with a payment frame, as Fandango's seat page shows one.
const page = (name: string): Touch => ({ url: 'https://tickets.example/seats', view: { w: 1, h: 1 }, target: button(name), fields: [], frames: ['https://js.stripe.com/v3/elements'], controls: [name] });

test('buttons that move to the checkout do not stop, even on a page with a payment frame', () => {
  for (const name of ['Continue To Checkout', 'Proceed to checkout', 'No, Skip to Checkout', 'Checkout', 'View cart', 'Continue to payment']) {
    assert.equal(stopFor({ presses: true }, page(name)), undefined, name);
  }
});

test('the final payment still stops for a yes', () => {
  for (const name of ['Pay $12.50', 'Place order', 'Complete purchase', 'Buy now', 'Confirm', 'Submit']) {
    assert.equal(stopFor({ presses: true }, page(name))?.reason, 'paying', name);
  }
});
