// The monitoring panel: one HTML page plus a small JSON and Server-Sent Events API over the event store,
// and CATScan's screens (the web/ package's build) at /monitor over its read API at /monitor/api.
import type { EndpointInput, EndpointView, PendingView } from '../settings/endpoints.ts';
import { parseOwnerPrice, type OwnerPrice, type PriceRow } from '../settings/prices.ts';
import { parseLimit, type Limits } from '../settings/limits.ts';

/** What the panel needs of Settings. view() never holds a key. */
export interface PanelSettings {
  view(): { endpoints: EndpointView[]; roles: Record<string, unknown>; pending: PendingView | null; owner: boolean; prices: PriceRow[]; limits: LimitsView };
  propose(input: EndpointInput): Promise<{ ok: true; pending: PendingView } | { ok: false; error: string }>;
  /** The owner's price of a model (null: back to the built-in one), live from the next call. Prices are not secret, so no confirmation. */
  setPrice(model: string, price: OwnerPrice | null): PriceRow[];
  /** How much runs at once. Browsers at once applies at the next open; tasks at once from the next start. */
  setLimits(next: Partial<Limits>): LimitsView;
}

/** The limits as saved, and the ones this process runs with. */
export type LimitsView = { saved: Limits; running: Limits };

type Done = { ok: boolean; message: string };

/** CATScan's Fixer screen: the flags, fixes, recipes and site notes, and taking a bad note or recipe out. */
export interface PanelWatch {
  view(): Promise<FixerView>;
  /** The note's key, as the view gives it. */
  removeNote(key: string): Promise<Done>;
  removeRecipe(name: string): Promise<Done>;
}

/** CATScan's Dream screen: the dream job's state and passes, and undoing one change or a whole pass. */
export interface PanelDream {
  view(): Promise<DreamView>;
  undo(change: string): Promise<Done>;
  undoPass(trace: string): Promise<Done>;
}
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isOpen, modelChange } from '../state.ts';
import type { Event, EventStore, ModelRouter, TaskControl, TaskId } from '../contracts.ts';
import type { MonitorApi } from '../monitor/http/router.ts';
import { scrub } from '../monitor/scrub.ts';
import type { DreamView } from '../memory/dream.ts';
import type { FixerView } from '../watch/view.ts';

const PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'content-security-policy':
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'",
};

/** The screens' build: scripts and styles from the panel itself, no inline script. */
const SCREEN_HEADERS = {
  'content-security-policy':
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; connect-src 'self'; img-src 'self' data:; media-src 'self'; base-uri 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
};

const FILE_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
};

const NOT_BUILT = `<!doctype html><meta charset="utf-8"><title>CATScan is not built</title>
<body style="font: 14px system-ui, sans-serif; margin: 40px; max-width: 60ch">
<h1 style="font-size: 18px">CATScan's screens are not built yet</h1>
<p>Build them once, then reload this page. The service does not need a restart.</p>
<pre style="background: #f3ede3; padding: 10px 12px">cd web &amp;&amp; npm install &amp;&amp; npm run build</pre>
<p>The read API answers at <a href="/monitor/api/traces">/monitor/api/traces</a> meanwhile.</p>`;

const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '::1', '[::1]'];

export async function startPanel(opts: {
  store: EventStore;
  control: TaskControl;
  router: Pick<ModelRouter, 'endpoints'>;
  port: number;
  host?: string;
  /** Host names to answer besides loopback, for a proxy on the same machine such as tailscale serve. */
  trustedHosts?: string[];
  /** CATScan's read API, served under /monitor/api. */
  monitor?: MonitorApi;
  /** The folder of CATScan's built screens, served at /monitor. Default web/dist. */
  screens?: string;
  /** The Settings screen's API: endpoints (keys never returned) and a change held for the owner's yes. */
  settings?: PanelSettings;
  /** The Fixer screen's API. */
  watch?: PanelWatch;
  /** The Dream screen's API, and the Trace screen's undo of one dream change. */
  dream?: PanelDream;
}): Promise<{ url: string; close(): Promise<void> }> {
  const { store, control, router } = opts;
  const host = opts.host ?? '127.0.0.1';
  const screens = resolve(opts.screens ?? fileURLToPath(new URL('../../web/dist', import.meta.url)));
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
    return LOOPBACK_HOSTS.includes(name) || (opts.trustedHosts ?? []).includes(name.toLowerCase());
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

  /** A file of the screens' build; any other address under /monitor gets index.html, and the screens route it. */
  async function screen(res: ServerResponse, path: string): Promise<void> {
    let rel: string;
    try {
      rel = decodeURIComponent(path.slice('/monitor'.length));
    } catch {
      return json(res, 400, { error: 'Bad address.' });
    }
    const file = resolve(screens, `.${rel}`);
    if (file !== screens && !file.startsWith(screens + sep)) return json(res, 404, { error: 'Not found.' });
    // Built files carry a content hash in their name, so they never change; a missing one is a 404, not the page.
    const asset = rel.startsWith('/assets/');
    const body = await fileOrNull(file);
    if (body) return sendScreen(res, file, body, asset);
    if (asset) return json(res, 404, { error: 'Not found.' });
    const index = await fileOrNull(resolve(screens, 'index.html'));
    if (!index) {
      res.writeHead(503, PAGE_HEADERS);
      res.end(NOT_BUILT);
      return;
    }
    sendScreen(res, 'index.html', index, false);
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!trusted(req)) return json(res, 403, { error: 'This request came from another site.' });
    const url = new URL(req.url ?? '/', 'http://panel');
    const path = url.pathname;
    if (path === '/monitor/api' || path.startsWith('/monitor/api/')) {
      return opts.monitor ? opts.monitor(req, res, path.slice('/monitor/api'.length) || '/', url.searchParams) : json(res, 404, { error: 'Not found.' });
    }
    if (req.method === 'GET' && (path === '/monitor' || path.startsWith('/monitor/'))) return screen(res, path);

    if (req.method === 'GET') {
      if (path === '/') {
        res.writeHead(200, PAGE_HEADERS);
        res.end(page);
        return;
      }
      if (path === '/api/state') {
        const state = store.state();
        const all = [...state.tasks.values()];
        // Each person's chat apart: with ?chatId= only that chat's tasks. `chats` lists every chat, newest task first.
        const chats = [...new Set(all.toSorted((a, b) => b.createdAt - a.createdAt).map((task) => task.channel.chatId))];
        const chatParam = url.searchParams.get('chatId');
        if (chatParam !== null && !/^-?\d+$/.test(chatParam)) return json(res, 400, { error: 'chatId must be a whole number.' });
        const tasks = chatParam === null ? all : all.filter((task) => task.channel.chatId === Number(chatParam));
        return json(res, 200, { tasks, chats, models: state.models, endpoints: router.endpoints(), lastSeq });
      }
      if (path === '/api/events') {
        const afterSeq = seqParam(url.searchParams.get('afterSeq'));
        if (afterSeq === 'bad') return json(res, 400, { error: 'afterSeq must be a whole number.' });
        const taskId = (url.searchParams.get('taskId') || undefined) as TaskId | undefined;
        return json(res, 200, store.events({ taskId, afterSeq }));
      }
      if (path === '/api/stream') return stream(req, res, url);
    }

    if (path === '/api/settings' && req.method === 'GET') {
      return opts.settings ? json(res, 200, opts.settings.view()) : json(res, 404, { error: 'Settings are not available here.' });
    }
    if (path === '/api/settings/endpoints' && req.method === 'POST') {
      if (!opts.settings) return json(res, 404, { error: 'Settings are not available here.' });
      // A write must come from the panel's own page: a browser always sends Origin on a POST.
      if (!req.headers.origin) return json(res, 403, { error: 'Send this from the Settings screen.' });
      const body = (await readJson(req)) as Record<string, unknown> | null;
      if (!body || typeof body !== 'object') return json(res, 400, { error: 'Send JSON {"name", "kind", "baseUrl"?, "key"?}.' });
      const input: EndpointInput = {
        name: String(body.name ?? ''),
        kind: body.kind === 'anthropic' ? 'anthropic' : body.kind === 'openai' ? 'openai' : ('' as never),
        ...(body.baseUrl === undefined ? {} : { baseUrl: body.baseUrl === null ? null : String(body.baseUrl) }),
        ...(typeof body.key === 'string' ? { key: body.key } : {}),
      };
      const result = await opts.settings.propose(input);
      return result.ok ? json(res, 202, { pending: result.pending }) : json(res, 400, { error: result.error });
    }

    if (path === '/api/settings/prices' && req.method === 'POST') {
      if (!opts.settings) return json(res, 404, { error: 'Settings are not available here.' });
      if (!req.headers.origin) return json(res, 403, { error: 'Send this from the Settings screen.' });
      const body = (await readJson(req)) as Record<string, unknown> | null;
      const model = typeof body?.model === 'string' ? body.model.trim() : '';
      if (!body || !model) return json(res, 400, { error: 'Send JSON {"model", "input", "output", "cacheRead"?, "cacheWrite"?}, or {"model", "reset": true}.' });
      if (body.reset === true) return json(res, 200, { prices: opts.settings.setPrice(model, null) });
      const price = parseOwnerPrice(body);
      if (typeof price === 'string') return json(res, 400, { error: price });
      return json(res, 200, { prices: opts.settings.setPrice(model, price) });
    }

    if (path === '/api/settings/limits' && req.method === 'POST') {
      if (!opts.settings) return json(res, 404, { error: 'Settings are not available here.' });
      if (!req.headers.origin) return json(res, 403, { error: 'Send this from the Settings screen.' });
      const body = (await readJson(req)) as Record<string, unknown> | null;
      if (!body || typeof body !== 'object') return json(res, 400, { error: 'Send JSON {"tasksAtOnce"?, "browsersAtOnce"?}.' });
      const next: Partial<Limits> = {};
      for (const key of ['tasksAtOnce', 'browsersAtOnce'] as const) {
        if (body[key] === undefined) continue;
        const n = parseLimit(body[key]);
        if (typeof n === 'string') return json(res, 400, { error: n });
        next[key] = n;
      }
      if (body.notteProxies !== undefined) {
        if (typeof body.notteProxies !== 'boolean') return json(res, 400, { error: '"notteProxies" is true or false.' });
        next.notteProxies = body.notteProxies;
      }
      return json(res, 200, { limits: opts.settings.setLimits(next) });
    }

    if (path === '/api/watch' && req.method === 'GET') {
      return opts.watch ? json(res, 200, scrub(await opts.watch.view()).value) : json(res, 404, { error: 'The Fixer screen is not available here.' });
    }
    if (path === '/api/dream' && req.method === 'GET') {
      return opts.dream ? json(res, 200, scrub(await opts.dream.view()).value) : json(res, 404, { error: 'The Dream screen is not available here.' });
    }
    const write = WRITES[path];
    if (write && req.method === 'POST') {
      const port = write.port === 'watch' ? opts.watch : opts.dream;
      if (!port) return json(res, 404, { error: `The ${write.screen} screen is not available here.` });
      // A write must come from the panel's own page: a browser always sends Origin on a POST.
      if (!req.headers.origin) return json(res, 403, { error: `Send this from the ${write.screen} screen.` });
      const body = (await readJson(req)) as Record<string, unknown> | null;
      const done = body && typeof body === 'object' ? await write.run(opts, body) : null;
      if (!done) return json(res, 400, { error: `Send JSON ${write.shape}.` });
      return done.ok ? json(res, 200, { message: done.message }) : json(res, 409, { error: done.message });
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

const word = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** The Fixer and Dream screens' writes: each reads its body, or answers null for a body it cannot use. */
const WRITES: Record<string, { port: 'watch' | 'dream'; screen: string; shape: string; run(opts: { watch?: PanelWatch; dream?: PanelDream }, body: Record<string, unknown>): Promise<Done> | null }> = {
  '/api/dream/undo': { port: 'dream', screen: 'Dream', shape: '{"change"}', run: (o, b) => (word(b.change) ? o.dream!.undo(word(b.change)) : null) },
  '/api/dream/undo-pass': { port: 'dream', screen: 'Dream', shape: '{"trace"}', run: (o, b) => (word(b.trace) ? o.dream!.undoPass(word(b.trace)) : null) },
  '/api/watch/recipes/remove': { port: 'watch', screen: 'Fixer', shape: '{"name"}', run: (o, b) => (word(b.name) ? o.watch!.removeRecipe(word(b.name)) : null) },
  '/api/watch/notes/remove': { port: 'watch', screen: 'Fixer', shape: '{"key"}', run: (o, b) => (word(b.key) ? o.watch!.removeNote(word(b.key)) : null) },
};

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

/** A file's bytes, or null when there is no file there (missing, or a folder). */
async function fileOrNull(path: string): Promise<Buffer | null> {
  try {
    return await readFile(path);
  } catch {
    return null;
  }
}

function sendScreen(res: ServerResponse, file: string, body: Buffer, immutable: boolean): void {
  res.writeHead(200, {
    ...SCREEN_HEADERS,
    'content-type': FILE_TYPES[extname(file)] ?? 'application/octet-stream',
    'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-store',
  });
  res.end(body);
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
