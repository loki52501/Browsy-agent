import { useEffect, useRef } from "react";

/** The trace an event of the live feed (/monitor/api/live) is about, if it says. */
function traceOf(event: unknown): string | null {
  const e = event as { traceId?: unknown; span?: { traceId?: unknown }; summary?: { traceId?: unknown } } | null;
  const id = e?.traceId ?? e?.span?.traceId ?? e?.summary?.traceId;
  return typeof id === "string" ? id : null;
}

/**
 * Keeps a screen current without a refresh: `reload` runs when the live feed reports an event (for
 * `traceId`, when given), at most twice a second, and every `pollMs` too. The poll covers a viewer
 * over a folder (web/scripts/panel.ts), which has no feed, and a feed that dropped.
 */
export function useLiveReload(reload: () => void, opts: { traceId?: string; pollMs?: number | null }): void {
  const latest = useRef(reload);
  latest.current = reload;
  useEffect(() => {
    let last = 0;
    let pending: ReturnType<typeof setTimeout> | null = null;
    const soon = () => {
      if (pending) return;
      const wait = Math.max(0, 500 - (Date.now() - last));
      pending = setTimeout(() => {
        pending = null;
        last = Date.now();
        latest.current();
      }, wait);
    };
    let source: EventSource | null = null;
    try {
      source = new EventSource("/monitor/api/live");
      source.onmessage = (m) => {
        let event: unknown = null;
        try {
          event = JSON.parse(m.data);
        } catch {
          return;
        }
        const id = traceOf(event);
        if (!opts.traceId || id === opts.traceId) soon();
      };
    } catch {
      source = null;
    }
    const timer = opts.pollMs ? setInterval(() => latest.current(), opts.pollMs) : null;
    return () => {
      source?.close();
      if (pending) clearTimeout(pending);
      if (timer) clearInterval(timer);
    };
  }, [opts.traceId, opts.pollMs]);
}
