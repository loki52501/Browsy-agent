import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Anomaly, StepRecord } from '../src/contracts.ts';
import * as d from '../src/agent/detectors.ts';

let n = 0;
/** A step that changed the page, unless overridden. */
const step = (o: Partial<StepRecord> = {}): StepRecord => ({
  i: ++n,
  tool: 'click',
  sig: 'click:e' + n,
  ok: true,
  mutating: true,
  effect: 'changed',
  fpAfter: 'fp-' + n,
  urlAfter: 'https://shop.test/list',
  ...o,
});
const types = (found: Anomaly[]) => found.map((a) => a.type);

test('loop: the same action three times on an unchanged page', () => {
  const steps = [1, 2, 3].map(() => step({ sig: 'click:e14', effect: 'none', fpAfter: 'same' }));
  const loop = d.detect(steps).find((a) => a.type === 'loop');
  assert.ok(loop, 'expected a loop anomaly');
  assert.equal(loop.severity, 'high');
  assert.equal(loop.evidence.count, 3);
  assert.equal(loop.evidence.sig, 'click:e14');
});

test('loop: repeating an action is fine while the page keeps changing', () => {
  const steps = [1, 2, 3, 4].map(() => step({ sig: 'click:e14' })); // pagination: new fingerprint each time
  assert.equal(types(d.detect(steps)).includes('loop'), false);
});

test('loop: two repeats are not yet a loop', () => {
  const steps = [1, 2].map(() => step({ sig: 'click:e14', effect: 'none', fpAfter: 'same' }));
  assert.equal(types(d.detect(steps)).includes('loop'), false);
});

test('oscillation: bouncing between two URLs', () => {
  const urls = ['https://a.test/x', 'https://a.test/y', 'https://a.test/x', 'https://a.test/y'];
  const steps = urls.map((u) => step({ tool: 'navigate', sig: 'navigate:' + u, effect: 'navigated', urlAfter: u }));
  const osc = d.detect(steps).find((a) => a.type === 'oscillation');
  assert.ok(osc, 'expected an oscillation anomaly');
  assert.equal(osc.severity, 'medium');
});

test('oscillation: visiting four different URLs is progress', () => {
  const steps = ['a', 'b', 'c', 'd'].map((p) =>
    step({ tool: 'navigate', effect: 'navigated', urlAfter: 'https://a.test/' + p }),
  );
  assert.equal(types(d.detect(steps)).includes('oscillation'), false);
});

test('oscillation: a hash change alone does not count as a new URL', () => {
  const urls = ['https://a.test/x', 'https://a.test/x#top', 'https://a.test/x', 'https://a.test/x#top'];
  const steps = urls.map((u) => step({ urlAfter: u }));
  assert.equal(types(d.detect(steps)).includes('oscillation'), false);
});

test('error streak: three failures in a row', () => {
  const steps = [step(), ...[1, 2, 3].map(() => step({ ok: false, effect: 'none', errorClass: 'timeout' }))];
  const streak = d.detect(steps).find((a) => a.type === 'error_streak');
  assert.ok(streak);
  assert.equal(streak.severity, 'high');
});

test('error streak: a success in between resets it', () => {
  const steps = [step({ ok: false }), step(), step({ ok: false }), step({ ok: false })];
  assert.equal(types(d.detect(steps)).includes('error_streak'), false);
});

test('stall: many actions and the page never moves', () => {
  const steps = Array.from({ length: 8 }, (_, k) =>
    step({ sig: 'click:e' + k, effect: 'none', fpAfter: 'stuck', urlAfter: 'https://a.test/form' }),
  );
  const stall = d.detect(steps).find((a) => a.type === 'stall');
  assert.ok(stall);
  assert.equal(stall.severity, 'high');
});

test('stall: not raised when a navigation happened in the window', () => {
  const steps = Array.from({ length: 8 }, (_, k) =>
    step({ sig: 'click:e' + k, effect: k === 5 ? 'navigated' : 'none', fpAfter: k < 5 ? 'one' : 'two' }),
  );
  assert.equal(types(d.detect(steps)).includes('stall'), false);
});

test('observe loop: looking at the same page three times without acting', () => {
  const steps = [1, 2, 3].map(() =>
    step({ tool: 'snapshot', sig: 'snapshot', mutating: false, effect: 'read', fpAfter: 'same' }),
  );
  const obs = d.detect(steps).find((a) => a.type === 'observe_loop');
  assert.ok(obs);
  assert.equal(obs.severity, 'low');
});

test('budget: warns once, at 80% of the step budget', () => {
  const eight = Array.from({ length: 8 }, () => step());
  assert.equal(types(d.detect(eight, { maxSteps: 10 })).includes('budget'), true);
  const nine = [...eight, step()];
  assert.equal(types(d.detect(nine, { maxSteps: 10 })).includes('budget'), false);
});

test('cooldown: the same anomaly is not raised again right away', () => {
  const steps = [1, 2, 3].map(() => step({ sig: 'click:e14', effect: 'none', fpAfter: 'same' }));
  const first = d.detect(steps);
  const again = d.detect([...steps, step({ sig: 'click:e14', effect: 'none', fpAfter: 'same' })], { recent: first });
  assert.equal(types(again).includes('loop'), false);
});

test('effectOf: classifies what an action did to the page', () => {
  const pre = { url: 'https://a.test/x', fp: 'f1', tabCount: 1, scrollY: 0 };
  assert.equal(d.effectOf(pre, { ...pre, tabCount: 2 }), 'new_tab');
  assert.equal(d.effectOf(pre, { ...pre, url: 'https://a.test/y' }), 'navigated');
  assert.equal(d.effectOf(pre, { ...pre, fp: 'f2' }), 'changed');
  assert.equal(d.effectOf(pre, { ...pre, scrollY: 400 }), 'scrolled');
  assert.equal(d.effectOf(pre, { ...pre, mutations: 3 }), 'changed');
  assert.equal(d.effectOf(pre, { ...pre }), 'none');
  assert.equal(d.effectOf(pre, { ...pre, url: 'https://a.test/x#section' }), 'none');
});

test('sigOf: stable across key order and code whitespace', () => {
  assert.equal(d.sigOf('click', { ref: 'e14', intent: 'open cart' }), 'click:e14');
  assert.equal(d.sigOf('click', { intent: 'something else', ref: 'e14' }), 'click:e14');
  assert.equal(
    d.sigOf('run_js', { code: 'return  document.title;\n' }),
    d.sigOf('run_js', { code: 'return document.title;' }),
  );
  assert.notEqual(d.sigOf('type', { ref: 'e2', text: 'a' }), d.sigOf('type', { ref: 'e2', text: 'b' }));
  assert.equal(
    d.sigOf('navigate', { url: 'https://A.test/x#frag' }),
    d.sigOf('navigate', { url: 'https://a.test/x' }),
  );
});

test('classifyPage: recognises a CAPTCHA wall', () => {
  const page = { title: 'Just a moment...', text: 'Verify you are human by completing the action below.', elements: [] };
  assert.equal(d.classifyPage(page).kind, 'captcha');
});

test('classifyPage: recognises a sign-in wall by its password field', () => {
  const page = {
    title: 'Sign in',
    text: 'Sign in to continue',
    elements: [
      { role: 'textbox', name: 'Email', type: 'email' },
      { role: 'textbox', name: 'Password', type: 'password' },
      { role: 'button', name: 'Sign in' },
    ],
  };
  assert.equal(d.classifyPage(page).kind, 'login_wall');
});

test('classifyPage: recognises an error page', () => {
  assert.equal(d.classifyPage({ title: '404 Not Found', text: 'The page was not found', elements: [] }).kind, 'error_page');
});

test('classifyPage: an ordinary page is ok', () => {
  const page = { title: 'Laptops', text: 'Showing 24 laptops. Sort by price.', elements: [{ role: 'link', name: 'Next' }] };
  assert.equal(d.classifyPage(page).kind, 'ok');
});

test('remedyFor: a loop remedy names the repeated action and tells the agent to change approach', () => {
  const r = d.remedyFor({ type: 'loop', evidence: { sig: 'click:e14', count: 3, label: 'button "Next"' } });
  assert.match(r.message, /button "Next"/);
  assert.match(r.message, /3 times/);
  assert.equal(r.kind, 'course_correct');
});

test('remedyFor: a CAPTCHA is for the captcha tool; a sign-in wall goes to the person', () => {
  const r = d.remedyFor({ type: 'blocked', evidence: { kind: 'captcha' } });
  assert.equal(r.kind, 'course_correct');
  assert.match(r.message, /Call captcha/);
  assert.equal(d.remedyFor({ type: 'blocked', evidence: { kind: 'login_wall' } }).kind, 'ask_user');
});

test('remedyFor: every anomaly type has a remedy', () => {
  for (const type of d.ANOMALY_TYPES) {
    const r = d.remedyFor({ type, evidence: {} });
    assert.ok(r && r.kind && r.message, 'no remedy for ' + type);
  }
});
