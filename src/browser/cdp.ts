// A minimal Chrome DevTools Protocol client over the global WebSocket.

export class CdpError extends Error {
  readonly kind: 'disconnected' | 'timeout' | 'protocol';
  constructor(kind: CdpError['kind'], message: string) {
    super(message);
    this.kind = kind;
  }
}

type Listener = (params: any, sessionId?: string) => void;

export type CdpClient = {
  send<T = any>(method: string, params?: Record<string, unknown>, sessionId?: string, timeoutMs?: number): Promise<T>;
  /** Subscribe to an event. Returns an unsubscribe function. */
  on(method: string, listener: Listener): () => void;
  readonly isClosed: () => boolean;
  close(): void;
};

export function connectCdp(url: string, opts: { connectTimeoutMs?: number; defaultTimeoutMs?: number } = {}): Promise<CdpClient> {
  const defaultTimeout = opts.defaultTimeoutMs ?? 30_000;
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
    const listeners = new Map<string, Set<Listener>>();
    let nextId = 1;
    let closed = false;

    const failAll = (reason: string): void => {
      closed = true;
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new CdpError('disconnected', reason));
      }
      pending.clear();
    };
    const connectTimer = setTimeout(() => {
      socket.close();
      reject(new CdpError('timeout', 'Timed out connecting to the browser'));
    }, opts.connectTimeoutMs ?? 15_000);

    socket.onmessage = (event) => {
      const message = JSON.parse(String(event.data));
      if (typeof message.id === 'number') {
        const entry = pending.get(message.id);
        if (!entry) return;
        pending.delete(message.id);
        clearTimeout(entry.timer);
        if (message.error) entry.reject(new CdpError('protocol', `${message.error.message ?? 'CDP error'}${message.error.data ? `: ${message.error.data}` : ''}`));
        else entry.resolve(message.result ?? {});
        return;
      }
      for (const listener of listeners.get(message.method) ?? []) listener(message.params ?? {}, message.sessionId);
    };
    socket.onclose = () => {
      clearTimeout(connectTimer);
      failAll('The browser connection closed');
      reject(new CdpError('disconnected', 'Could not connect to the browser'));
    };
    socket.onerror = () => {
      /* onclose follows and carries the failure */
    };
    socket.onopen = () => {
      clearTimeout(connectTimer);
      resolve({
        send(method, params = {}, sessionId, timeoutMs = defaultTimeout) {
          if (closed) return Promise.reject(new CdpError('disconnected', 'The browser connection is closed'));
          const id = nextId++;
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              pending.delete(id);
              rej(new CdpError('timeout', `${method} took longer than ${timeoutMs} ms`));
            }, timeoutMs);
            pending.set(id, { resolve: res, reject: rej, timer });
            socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
          });
        },
        on(method, listener) {
          let set = listeners.get(method);
          if (!set) listeners.set(method, (set = new Set()));
          set.add(listener);
          return () => set.delete(listener);
        },
        isClosed: () => closed,
        close() {
          if (closed) return;
          failAll('The browser connection was closed');
          socket.close();
        },
      });
    };
  });
}
