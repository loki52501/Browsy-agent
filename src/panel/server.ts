// The monitoring panel: one HTML page plus a small JSON and Server-Sent Events API over the event store.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { isOpen, modelChange } from '../state.ts';
import type { Event, EventStore, ModelRouter, TaskControl, TaskId } from '../contracts.ts';
import type { MonitorApi } from '../monitor/http/router.ts';

const PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'content-security-policy':
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'",
};

const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '::1', '[::1]'];

export async function startPanel(opts: {
  store: EventStore;
  control: TaskControl;
  router: Pick<ModelRouter, 'endpoints'>;
  port: number;
  host?: string;
  /** CATScan's read API, served under /monitor/api. */
  monitor?: MonitorApi;
}): Promise<{ url: string; close(): Promise<void> }> {
  const { store, control, router } = opts;
  const host = opts.host ?? '127.0.0.1';
  const page = readFileSync(new URL('./panel.html', import.meta.url));
  const streams = new Set<ServerResponse>();
  let lastSeq = store.events().at(-1)?.seq ?? 0;
  const unsubscribe = store.subscribe((event) => {
    lastSeq = event.seq;
  });

  /** Refuses other sites' pages: a foreign Origin on a write, and (on loopback) a foreign Host, which DNS rebinding sends. */
  function trusted(req: IncomingMessage): boolean {
    const origin = req.headers.origin;
    if (req.method !== 'GET' && origin !== undefined && hostOf(origin) !== req.headers.host) return false;
    if (!LOOPBACK_HOSTS.includes(host)) return true;
    const name = (req.headers.host ?? '').replace(/:\d+$/, '');
    return LOOPBACK_HOSTS.includes(name);
  }

  function stream(req: IncomingMessage, res: ServerResponse, url: URL): void {
    const header = req.headers['last-event-id'];
    const afterSeq = seqParam((Array.isArray(header) ? header[0] : header) ?? url.searchParams.get('afterSeq'));
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write('retry: 2000\n\n');
    const write = (event: Event) => {
      res.write(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`);
    };
    // Replay and subscribe in one synchronous step, so no event falls between them.
    if (typeof afterSeq === 'number') for (const event of store.events({ afterSeq })) write(event);
    const stop = store.subscribe(write);
    const ping = setInterval(() => res.write(': ping\n\n'), 15_000);
    streams.add(res);
    req.on('close', () => {
      stop();
      clearInterval(ping);
      streams.delete(res);
    });
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!trusted(req)) return json(res, 403, { error: 'This request came from another site.' });
    const url = new URL(req.url ?? '/', 'http://panel');
    const path = url.pathname;
    if (opts.monitor && (path === '/monitor/api' || path.startsWith('/monitor/api/'))) return opts.monitor(req, res, path.slice('/monitor/api'.length) || '/', url.searchParams);

    if (req.method === 'GET') {
      if (path === '/') {
        res.writeHead(200, PAGE_HEADERS);
        res.end(page);
        return;
      }
      if (path === '/api/state') {
        const state = store.state();
        return json(res, 200, { tasks: [...state.tasks.values()], models: state.models, endpoints: router.endpoints(), lastSeq });
      }
      if (path === '/api/events') {
        const afterSeq = seqParam(url.searchParams.get('afterSeq'));
        if (afterSeq === 'bad') return json(res, 400, { error: 'afterSeq must be a whole number.' });
        const taskId = (url.searchParams.get('taskId') || undefined) as TaskId | undefined;
        return json(res, 200, store.events({ taskId, afterSeq }));
      }
      if (path === '/api/stream') return stream(req, res, url);
    }

    if (req.method === 'POST') {
      const stopMatch = /^\/api\/tasks\/([^/]+)\/stop$/.exec(path);
      if (stopMatch) {
        const task = store.state().tasks.get(decodeURIComponent(stopMatch[1] ?? '') as TaskId);
        if (!task) return json(res, 404, { error: 'No such task.' });
        if (!isOpen(task)) return json(res, 409, { error: 'This task has already finished.' });
        store.append({ type: 'task.stop_requested', taskId: task.id, by: 'panel' });
        control.stop(task.id);
        return json(res, 202, { ok: true });
      }
      if (path === '/api/models') {
        const input = modelInput(await readJson(req));
        if (!input) return json(res, 400, { error: 'Send JSON {"role", "endpoint"?, "model"}.' });
        const change = modelChange(store.state(), router.endpoints().map((e) => e.name), input);
        if (!change.ok) return json(res, 400, { error: change.error });
        store.append({ type: 'settings.model', role: change.role, choice: change.choice });
        return json(res, 200, { role: change.role, choice: change.choice });
      }
    }

    json(res, 404, { error: 'Not found.' });
  }

  const server = createServer((req, res) => {
    route(req, res).catch((err: unknown) => {
      console.error(`Panel request ${req.method} ${req.url} failed:`, err);
      if (res.headersSent) res.end();
      else json(res, 500, { error: 'Internal error.' });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${port}`,
    close() {
      unsubscribe();
      for (const res of streams) res.end();
      return new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function hostOf(origin: string): string | undefined {
  try {
    return new URL(origin).host;
  } catch {
    return undefined;
  }
}

function seqParam(raw: string | null | undefined): number | undefined | 'bad' {
  if (raw === null || raw === undefined || raw === '') return undefined;
  const n = Number(raw);
  return Number.isInteger(n) ? n : 'bad';
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > 64 * 1024) return undefined;
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return undefined;
  }
}

function modelInput(body: unknown): { role: string; endpoint?: string; model: string } | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const { role, endpoint, model } = body as Record<string, unknown>;
  if (typeof role !== 'string' || typeof model !== 'string') return undefined;
  if (endpoint === undefined || endpoint === null) return { role, model };
  return typeof endpoint === 'string' ? { role, endpoint, model } : undefined;
}
