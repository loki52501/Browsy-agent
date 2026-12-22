// A limit on the browsers open at once across all tasks. A worker over it waits its turn, first come
// first; a close (or a failed open) frees the place, and a wait ends when its signal aborts.
import type { BrowserProvider, BrowserSession } from '../contracts.ts';

export function limitBrowsers(provider: BrowserProvider, limit: () => number): BrowserProvider {
  let open = 0;
  const line: (() => void)[] = [];
  const free = (): void => {
    open--;
    while (line.length > 0 && open < limit()) {
      open++;
      line.shift()!();
    }
  };
  const place = (signal?: AbortSignal): Promise<void> => {
    if (open < limit() && line.length === 0) {
      open++;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      const enter = (): void => {
        signal?.removeEventListener('abort', leave);
        resolve();
      };
      const leave = (): void => {
        line.splice(line.indexOf(enter), 1);
        reject(signal?.reason);
      };
      signal?.addEventListener('abort', leave, { once: true });
      line.push(enter);
    });
  };
  return {
    name: provider.name,
    async open(signal, opts) {
      await place(signal);
      let session: BrowserSession;
      try {
        session = await provider.open(signal, opts);
      } catch (error) {
        free();
        throw error;
      }
      let closed = false;
      // The session's own methods stay bound to it; only close is wrapped, to free the place once.
      return new Proxy(session, {
        get(target, key, receiver) {
          if (key !== 'close') {
            const value: unknown = Reflect.get(target, key, receiver);
            return typeof value === 'function' ? value.bind(target) : value;
          }
          return async () => {
            try {
              await target.close();
            } finally {
              if (!closed) {
                closed = true;
                free();
              }
            }
          };
        },
      });
    },
  };
}
