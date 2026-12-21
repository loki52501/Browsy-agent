import type { MetricPoint } from './model.ts';

const MINUTE = 60_000;

/**
 * Per-minute sums and counts kept in memory until the recorder writes them: store time per method,
 * gauges (free memory, queue lengths), dropped spans, short commands that were counted, not stored.
 */
export class MetricBuffer {
  private points = new Map<string, MetricPoint>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  add(name: string, value: number, count = 1): void {
    const minute = Math.floor(this.now() / MINUTE) * MINUTE;
    const key = `${name}\u0000${minute}`;
    const p = this.points.get(key);
    if (p) {
      p.value += value;
      p.count += count;
    } else {
      this.points.set(key, { name, minute, value, count });
    }
  }

  drain(): MetricPoint[] {
    const out = [...this.points.values()];
    this.points = new Map();
    return out;
  }
}
