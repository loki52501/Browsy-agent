// The agent's own pointer: a visible arrow that travels to each click the way a hand moves a mouse,
// while real mouse-move events follow the same path. The page's scripts cannot read or click it.

export type Point = { x: number; y: number };
export type PointerStyle = { label: string; color: string };

const easeInOut = (t: number): number => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

/** How long a hand takes to cover `distance` pixels: quick for short hops, never slow for long ones. */
export function travelMs(distance: number): number {
  return Math.round(Math.min(650, 140 + 110 * Math.log2(1 + distance / 90)));
}

/**
 * Points along a curved path from `from` to `to`, ending exactly on `to`.
 * A straight line at constant speed is what a script does; a hand arcs, starts slow, and slows into the target.
 * `rand` returns numbers in [0, 1) so tests can fix the path.
 */
export function pathBetween(from: Point, to: Point, rand: () => number = Math.random): Point[] {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const distance = Math.hypot(dx, dy);
  if (distance < 2) return [{ ...to }];
  const steps = Math.max(6, Math.min(28, Math.round(distance / 28)));
  // Two control points pushed off the straight line, both to the same side, by up to a fifth of the distance.
  const side = rand() < 0.5 ? -1 : 1;
  const bow = () => side * distance * (0.06 + rand() * 0.14);
  const nx = -dy / distance;
  const ny = dx / distance;
  const c1 = { x: from.x + dx * 0.3 + nx * bow(), y: from.y + dy * 0.3 + ny * bow() };
  const c2 = { x: from.x + dx * 0.72 + nx * bow(), y: from.y + dy * 0.72 + ny * bow() };
  const points: Point[] = [];
  for (let i = 1; i <= steps; i++) {
    const t = easeInOut(i / steps);
    const u = 1 - t;
    const wobble = i === steps ? 0 : 1;
    points.push({
      x: Math.round((u * u * u * from.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * to.x + (rand() - 0.5) * wobble) * 10) / 10,
      y: Math.round((u * u * u * from.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * to.y + (rand() - 0.5) * wobble) * 10) / 10,
    });
  }
  points[points.length - 1] = { ...to };
  return points;
}

/** A click lands near the middle of its target, not on the exact centre every time. */
export function aimWithin(box: { x: number; y: number; w: number; h: number }, rand: () => number = Math.random): Point {
  const spread = (size: number) => (rand() - 0.5) * Math.min(size * 0.3, 12);
  return { x: Math.round((box.x + spread(box.w)) * 10) / 10, y: Math.round((box.y + spread(box.h)) * 10) / 10 };
}

/**
 * Runs inside the page (sent with toString, so it must be self-contained).
 * Draws the pointer, glides it along `points` over `ms`, and optionally shows a click ring at the end.
 * It lives in a closed shadow root on its own element: no page text, no interactive element, no pointer events.
 */
export function pagePointer(points: { x: number; y: number }[], ms: number, click: boolean, label: string, color: string): boolean {
  const TAG = 'browsy-pointer';
  const w = window as unknown as { __browsyPointer?: { arrow: HTMLElement; ring: HTMLElement; tag: HTMLElement; at: { x: number; y: number }; run: number } };
  let state = w.__browsyPointer;
  if (!state || !document.documentElement.contains(state.arrow.getRootNode({ composed: true }) as Node)) {
    document.querySelectorAll(TAG).forEach((old) => old.remove());
    const host = document.createElement(TAG);
    host.setAttribute('aria-hidden', 'true');
    host.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none;';
    const root = host.attachShadow({ mode: 'closed' });
    const arrow = document.createElement('div');
    arrow.style.cssText = 'position:fixed;left:0;top:0;width:22px;height:22px;pointer-events:none;will-change:transform;filter:drop-shadow(0 1px 2px rgba(0,0,0,.45));';
    arrow.innerHTML =
      '<svg width="22" height="22" viewBox="0 0 22 22"><path d="M3 2 L3 17 L7.2 13.4 L10 19.6 L12.6 18.4 L9.8 12.4 L15.4 12.2 Z" stroke="#fff" stroke-width="1.4" stroke-linejoin="round"/></svg>';
    const tag = document.createElement('div');
    tag.style.cssText =
      'position:fixed;left:0;top:0;pointer-events:none;font:600 11px/1 system-ui,sans-serif;color:#fff;padding:3px 6px;border-radius:9px;white-space:nowrap;max-width:180px;overflow:hidden;text-overflow:ellipsis;will-change:transform;';
    const ring = document.createElement('div');
    ring.style.cssText = 'position:fixed;left:0;top:0;width:28px;height:28px;margin:-14px 0 0 -14px;border-radius:50%;pointer-events:none;opacity:0;';
    root.append(ring, arrow, tag);
    document.documentElement.appendChild(host);
    state = w.__browsyPointer = { arrow, ring, tag, at: points[0] ?? { x: 40, y: 40 }, run: 0 };
  }
  const s = state;
  (s.arrow.querySelector('path') as SVGPathElement).setAttribute('fill', color);
  s.tag.style.background = color;
  s.tag.textContent = label;
  s.ring.style.border = `2px solid ${color}`;
  const place = (p: { x: number; y: number }): void => {
    s.at = p;
    s.arrow.style.transform = `translate(${p.x - 3}px, ${p.y - 2}px)`;
    s.tag.style.transform = `translate(${p.x + 14}px, ${p.y + 16}px)`;
  };
  const run = ++s.run;
  const last = points[points.length - 1];
  if (!last) return true;
  const finish = (): void => {
    place(last);
    if (!click) return;
    s.ring.style.transform = `translate(${last.x}px, ${last.y}px)`;
    s.ring.animate([{ opacity: 0.9, scale: '0.4' }, { opacity: 0, scale: '1.6' }], { duration: 420, easing: 'ease-out' });
  };
  if (ms <= 0 || points.length === 1) {
    finish();
    return true;
  }
  const started = performance.now();
  const frame = (now: number): void => {
    if (run !== s.run) return;
    const progress = Math.min(1, (now - started) / ms);
    const exact = progress * (points.length - 1);
    const a = points[Math.floor(exact)] ?? last;
    const b = points[Math.min(points.length - 1, Math.floor(exact) + 1)] ?? last;
    const mix = exact - Math.floor(exact);
    place({ x: a.x + (b.x - a.x) * mix, y: a.y + (b.y - a.y) * mix });
    if (progress < 1) requestAnimationFrame(frame);
    else finish();
  };
  requestAnimationFrame(frame);
  return true;
}
