import test from 'node:test';
import assert from 'node:assert/strict';
import type { Observation } from '../src/contracts.ts';
import { codeRefusal, renderChange, renderObservation, renderResult } from '../src/agent/tools.ts';

const filler = Array.from({ length: 40 }, (_, i) => ({ ref: `e${i + 10}`, role: 'link', name: `Result ${i + 1}` }));
const page = (extra: Partial<Observation> = {}): Observation => ({
  url: 'https://shop.test/results',
  title: 'Results',
  text: ['Showing 40 flights', ...filler.map((e) => `${e.name} details and price`)].join('\n'),
  elements: [{ ref: 'e1', role: 'button', name: 'Book' }, { ref: 'e2', role: 'textbox', name: 'From', type: 'text', value: 'Delhi' }, ...filler],
  fp: 'f1',
  tabCount: 1,
  scrollY: 0,
  ...extra,
});

test('a panel that opens on the same page is reported as what appeared, not as the whole page again', () => {
  const before = page();
  const after = page({
    elements: [...before.elements, { ref: 'e90', role: 'button', name: 'Book now (Value fare)' }, { ref: 'e91', role: 'button', name: 'Book now (Flexi fare)' }],
    text: before.text + '\nChoose your fare\nValue fare 9,189',
  });
  const report = renderChange(before, after);
  assert.ok(report);
  assert.match(report, /Appeared \(2\):\ne90 button "Book now \(Value fare\)"\ne91 button "Book now \(Flexi fare\)"/);
  assert.match(report, /New text:\nChoose your fare\nValue fare 9,189/);
  assert.equal(report.includes('Result 7'), false, 'unchanged content is not repeated');
  assert.ok(report.length < renderObservation(after).length / 5);
});

test('a changed value, a vanished element and an unchanged page are each said plainly', () => {
  const before = page();
  const typed = renderChange(before, page({ elements: before.elements.map((e) => (e.ref === 'e2' ? { ...e, value: 'Goa' } : e)) }));
  assert.match(typed ?? '', /Changed \(1\):\ne2 textbox "From" = "Goa"/);
  assert.match(renderChange(before, page({ elements: before.elements.filter((e) => e.ref !== 'e1') })) ?? '', /Gone \(1\): e1/);
  assert.equal(renderChange(before, page()), 'Nothing on the page changed.');
  assert.equal(renderChange(before, page({ scrollY: 600 })), 'Nothing on the page changed. Scrolled to 600 px.');
});

test('a different address, or a page that mostly changed, is shown whole', () => {
  const before = page();
  assert.equal(renderChange(before, page({ url: 'https://shop.test/checkout' })), undefined);
  assert.notEqual(renderChange(before, page({ url: before.url + '#fares' })), undefined, 'a hash alone is the same page');
  const rebuilt = page({ elements: filler.map((e, i) => ({ ...e, ref: `e${i + 200}` })), text: filler.map((e) => `New ${e.name}`).join('\n') });
  assert.equal(renderChange(before, rebuilt), undefined);
  assert.match(renderResult('button "Book"', { tool: 'click', ref: 'e1' }, { ok: true }, [], rebuilt, before), /Elements \(40\):/);
});

test('a code action of up to 5 lines is allowed; a longer one, or one hiding a script in a long line, is refused with the reason', () => {
  assert.equal(codeRefusal('return document.title;'), undefined);
  assert.equal(codeRefusal(['const a = 1;', '', 'const b = 2;', 'const c = 3;', 'const d = 4;', 'return a + b + c + d;'].join('\n')), undefined, 'blank lines do not count');
  assert.match(codeRefusal(Array.from({ length: 6 }, (_, i) => `const v${i} = ${i};`).join('\n')) ?? '', /limited to 5 lines and this one has 6/);
  assert.match(codeRefusal('return [' + '1,'.repeat(150) + '];') ?? '', /at most 200 characters/);
});
