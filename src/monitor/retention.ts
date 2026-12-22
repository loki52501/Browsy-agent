// Hourly clean-up: spans, payloads, metric points and replay videos past their keep time are deleted; summaries stay.
// Ported from CATScan unchanged.
import { deleteReplaysBefore } from './replays.ts';
import type { MetricBuffer } from './metrics.ts';
import type { TelemetryStore } from './store/TelemetryStore.ts';

export interface RetentionDays {
  spans: number;
  payloads: number;
  metrics: number;
}

const DAY = 24 * 3600_000;

/** One clean-up pass; the counts go to the metrics so the Store screen can show them. */
export async function cleanUp(store: TelemetryStore, days: RetentionDays, metrics: MetricBuffer, now = Date.now(), replays?: { dir: string; days: number }): Promise<void> {
  try {
    if (replays) metrics.add('telemetry.cleanup.replays', deleteReplaysBefore(replays.dir, now - replays.days * DAY), 1);
    const deleted = await store.deleteBefore({
      spans: new Date(now - days.spans * DAY),
      payloads: new Date(now - days.payloads * DAY),
      metrics: new Date(now - days.metrics * DAY),
    });
    metrics.add('telemetry.cleanup.spans', deleted.spans, 1);
    metrics.add('telemetry.cleanup.payloads', deleted.payloads, 1);
    metrics.add('telemetry.cleanup.metrics', deleted.metrics, 1);
  } catch {
    metrics.add('telemetry.cleanup.errors', 1, 1);
  }
}

/** Runs a clean-up a minute after start, then every hour; returns a stop function. */
export function startRetention(store: TelemetryStore, days: RetentionDays, metrics: MetricBuffer, replays?: { dir: string; days: number }): () => void {
  const first = setTimeout(() => void cleanUp(store, days, metrics, Date.now(), replays), 60_000);
  const hourly = setInterval(() => void cleanUp(store, days, metrics, Date.now(), replays), 3600_000);
  first.unref?.();
  hourly.unref?.();
  return () => {
    clearTimeout(first);
    clearInterval(hourly);
  };
}
