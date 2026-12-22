// The browsers open now, by session id, for CATScan's live view. A viewer watching one starts its
// screencast; every viewer of that browser shares it, a new viewer gets the latest picture at once,
// and the screencast stops when the last viewer leaves or the browser closes. Pictures are only
// passed on, never recorded. Nothing a viewer does reaches the browser: there is no way back.
import type { BrowserSession, ScreenFrame } from '../contracts.ts';

type Viewer = { onFrame: (frame: ScreenFrame) => void; onEnd: () => void };
type Entry = { session: BrowserSession; viewers: Set<Viewer>; stop: Promise<(() => Promise<void>) | null> | null; last: ScreenFrame | null };

export class LiveBrowsers {
  private readonly open = new Map<string, Entry>();

  add(sessionId: string, session: BrowserSession): void {
    if (session.screencast) this.open.set(sessionId, { session, viewers: new Set(), stop: null, last: null });
  }

  /** The browser closed: its viewers are told, its screencast stopped. */
  remove(sessionId: string): void {
    const entry = this.open.get(sessionId);
    if (!entry) return;
    this.open.delete(sessionId);
    for (const viewer of entry.viewers) viewer.onEnd();
    void entry.stop?.then((stop) => stop?.());
  }

  isOpen(sessionId: string): boolean {
    return this.open.has(sessionId);
  }

  /** Starts watching; returns the function that stops, or null when the browser is not open (or cannot stream). */
  watch(sessionId: string, onFrame: (frame: ScreenFrame) => void, onEnd: () => void): (() => void) | null {
    const entry = this.open.get(sessionId);
    if (!entry || !entry.session.screencast) return null;
    const viewer: Viewer = { onFrame, onEnd };
    entry.viewers.add(viewer);
    if (entry.last) onFrame(entry.last);
    entry.stop ??= entry.session
      .screencast((frame) => {
        entry.last = frame;
        for (const v of entry.viewers) v.onFrame(frame);
      })
      .catch(() => null);
    return () => {
      entry.viewers.delete(viewer);
      if (entry.viewers.size > 0 || !entry.stop) return;
      const stopping = entry.stop;
      entry.stop = null;
      entry.last = null;
      void stopping.then((stop) => stop?.());
    };
  }
}
