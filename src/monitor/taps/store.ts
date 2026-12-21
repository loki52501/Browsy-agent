// The Store layer's tap. Store calls are counters, not spans: each outermost call adds its time to the
// span it ran in (store time, store calls) and to a per-minute total for its method. The event log
// writes synchronously, and an append's time includes the listeners it runs (the gateway, the panel's
// streams); an append made by a listener inside another append is counted, not charged again.
// Ported from CATScan's store tap for Browsy's event log; telemetry's own store is never counted.
import { performance } from 'node:perf_hooks';
import type { EventStore } from '../../contracts.ts';
import type { Tracer } from '../tracer.ts';

export function traceEventStore(store: EventStore, tracer: Tracer): EventStore {
  let depth = 0;
  const timed = <T>(method: string, run: () => T): T => {
    const start = performance.now();
    depth += 1;
    try {
      return run();
    } finally {
      depth -= 1;
      tracer.storeCall(method, performance.now() - start, depth === 0);
    }
  };
  return {
    append: (body) => timed('append', () => store.append(body)),
    events: (filter) => timed('events', () => store.events(filter)),
    state: () => store.state(),
    subscribe: (listener) => store.subscribe(listener),
  };
}
