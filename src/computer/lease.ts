// The account runs one smol machine at a time (docs/explore/smol.md), so every running machine of
// this service holds this one lease. A live task goes first; background work waits behind it. A
// paused machine does not need the lease: smol lets another machine start while one is paused.

export type Priority = 'live' | 'background';

/** The lease was not free within the wait. */
export class LeaseBusy extends Error {}

export interface MachineLease {
  /**
   * Resolves with the release once the lease is this caller's. `waitMs` bounds the wait (a live task
   * waits a few seconds, then reads the page the ordinary way); without it the caller waits its turn.
   */
  acquire(priority: Priority, opts?: { waitMs?: number; signal?: AbortSignal }): Promise<() => void>;
  /** Whether someone holds it now. */
  held(): boolean;
  /** Whether a live task is waiting for it: background work holding it then gives way (pauses its machine and lets go). */
  liveWaiting(): boolean;
}

type Waiter = { priority: Priority; grant: (release: () => void) => void };

export function createLease(): MachineLease {
  let holder = false;
  const queue: Waiter[] = [];

  const release = (): void => {
    const next = queue.findIndex((w) => w.priority === 'live');
    const [waiter] = queue.splice(next >= 0 ? next : 0, 1);
    if (!waiter) {
      holder = false;
      return;
    }
    waiter.grant(once());
  };
  const once = (): (() => void) => {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      release();
    };
  };

  return {
    held: () => holder,
    liveWaiting: () => queue.some((w) => w.priority === 'live'),
    acquire(priority, opts = {}) {
      if (!holder) {
        holder = true;
        return Promise.resolve(once());
      }
      return new Promise((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const leave = (error: Error): void => {
          const at = queue.indexOf(waiter);
          if (at >= 0) queue.splice(at, 1);
          clearTimeout(timer);
          reject(error);
        };
        const waiter: Waiter = {
          priority,
          grant: (granted) => {
            clearTimeout(timer);
            opts.signal?.removeEventListener('abort', onAbort);
            resolve(granted);
          },
        };
        const onAbort = (): void => leave(new LeaseBusy('The wait for the machine was stopped.'));
        queue.push(waiter);
        if (opts.waitMs !== undefined) timer = setTimeout(() => leave(new LeaseBusy(`The machine was not free within ${Math.round(opts.waitMs! / 1000)} s.`)), opts.waitMs);
        opts.signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
  };
}
