import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { findChrome, localChrome } from '../src/browser/local.ts';
import { aimWithin, pathBetween, travelMs } from '../src/browser/pointer.ts';
import { startSite } from './site.ts';

const seeded = (seed: number) => () => {
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
};

test('a path ends exactly on its target and never jumps', () => {
  const from = { x: 100, y: 100 };
  const to = { x: 700, y: 420 };
  const path = pathBetween(from, to, seeded(7));
  assert.deepEqual(path.at(-1), to);
  let previous = from;
  for (const point of path) {
    assert.ok(Math.hypot(point.x - previous.x, point.y - previous.y) < 120, 'no step longer than a hand could move in one frame');
    previous = point;
  }
});

test('a path bows away from the straight line and slows into the target', () => {
  const from = { x: 0, y: 0 };
  const to = { x: 600, y: 0 };
  const path = pathBetween(from, to, seeded(3));
  assert.ok(Math.max(...path.map((p) => Math.abs(p.y))) > 15, 'a straight line is what a script draws');
  const step = (i: number) => Math.hypot(path[i]!.x - path[i - 1]!.x, path[i]!.y - path[i - 1]!.y);
  const middle = Math.floor(path.length / 2);
  assert.ok(step(middle) > step(path.length - 1) * 2, 'the last step is much shorter than a middle one');
});

test('the same random source gives the same path, and a tiny hop is one point', () => {
  assert.deepEqual(pathBetween({ x: 1, y: 2 }, { x: 300, y: 200 }, seeded(5)), pathBetween({ x: 1, y: 2 }, { x: 300, y: 200 }, seeded(5)));
  assert.deepEqual(pathBetween({ x: 10, y: 10 }, { x: 11, y: 10 }), [{ x: 11, y: 10 }]);
});

test('travel time grows with distance and stays under two thirds of a second', () => {
  assert.ok(travelMs(50) < travelMs(400));
  assert.ok(travelMs(400) < travelMs(1600));
  assert.ok(travelMs(10) >= 140 && travelMs(5000) <= 650);
});

test('a click is aimed inside its target, even a small one', () => {
  const random = seeded(11);
  for (const box of [{ x: 200, y: 100, w: 120, h: 40 }, { x: 50, y: 50, w: 10, h: 8 }]) {
    for (let i = 0; i < 50; i++) {
      const at = aimWithin(box, random);
      assert.ok(Math.abs(at.x - box.x) < box.w / 2 && Math.abs(at.y - box.y) < box.h / 2, JSON.stringify({ box, at }));
    }
  }
});

const skip = findChrome() ? false : 'Chrome not found';
let site: Awaited<ReturnType<typeof startSite>>;
before(async () => {
  site = await startSite();
});
after(async () => {
  await site.close();
});

test('real Chrome: the page sees a hand-like approach, the click still lands, and the agent never sees the pointer', { skip }, async () => {
  const plain = await localChrome().open();
  const withPointer = await localChrome({ pointer: true }).open(undefined, { label: 'Table at Lucas' });
  try {
    for (const session of [plain, withPointer]) {
      assert.deepEqual(await session.act({ tool: 'navigate', url: site.url + '/' }), { ok: true });
      await session.act({ tool: 'run_js', code: "window.moves = []; document.addEventListener('mousemove', (e) => window.moves.push([e.clientX, e.clientY, e.isTrusted]), true); return 1" });
      const count = (await session.observe()).elements.find((e) => e.name === 'Count');
      assert.ok(count);
      assert.deepEqual(await session.act({ tool: 'click', ref: count.ref }), { ok: true });
      const again = (await session.observe()).elements.find((e) => e.name.startsWith('Clicked'));
      assert.ok(again, 'the first click landed');
      assert.deepEqual(await session.act({ tool: 'click', ref: again.ref }), { ok: true });
    }
    const [seenPlain, seenPointer] = [await plain.observe(), await withPointer.observe()];
    assert.match(seenPointer.text, /Clicked 2 times/, 'the pointer does not get in the way of a second click on the same spot');
    assert.equal(seenPointer.text, seenPlain.text, 'page text is the same with and without the pointer');
    assert.deepEqual(seenPointer.elements.map((e) => [e.role, e.name]), seenPlain.elements.map((e) => [e.role, e.name]));
    assert.equal(seenPointer.fp, seenPlain.fp, 'the fingerprint ignores the pointer');

    const read = async (session: typeof plain, code: string) => {
      const result = await session.act({ tool: 'run_js', code });
      assert.ok(result.ok);
      return JSON.parse(result.output ?? 'null');
    };
    const moves: [number, number, boolean][] = await read(withPointer, 'return window.moves');
    assert.ok(moves.length >= 6, `the page saw a trail of moves, not one jump: ${moves.length}`);
    assert.ok(moves.every((move) => move[2]), 'every move is a real input event');
    assert.equal((await read(plain, 'return window.moves')).length <= 2, true, 'without the pointer the mouse just appears on the target');

    const drawn = await read(withPointer, "const el = document.querySelector('browsy-pointer'); const r = el && el.getBoundingClientRect(); return { present: Boolean(el), openRoot: Boolean(el && el.shadowRoot), size: r && [r.width, r.height], hit: document.elementFromPoint(window.moves.at(-1)[0], window.moves.at(-1)[1]).tagName }");
    assert.deepEqual(drawn, { present: true, openRoot: false, size: [0, 0], hit: 'BUTTON' });
    assert.equal((await read(plain, "return Boolean(document.querySelector('browsy-pointer'))")), false);
  } finally {
    await plain.close();
    await withPointer.close();
  }
});
