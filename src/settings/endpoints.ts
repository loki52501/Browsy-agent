// The model endpoints and their keys, which the Settings screen can change. Keys live only here and
// in BROWSY_MODELS_FILE (mode 600, beside the live env file): never in the event log, spans, payloads
// or the service's output, and no API returns one; the screen sees that one is set, its last 4
// characters and when it was set. A change of a key or a base address is held in memory until the
// owner says yes in Telegram, then applied live: the next model call uses it, with no restart.
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { EndpointKind, ModelEndpoint, ModelRouter } from '../contracts.ts';
import { anthropicEndpoint } from '../models/anthropic.ts';
import { openaiEndpoint } from '../models/openai.ts';

export type EndpointConfig = { name: string; kind: EndpointKind; baseUrl?: string; key: string; keySetAt: number | null };
/** What the Settings screen sees of an endpoint: never the key. */
export type EndpointView = { name: string; kind: EndpointKind; baseUrl: string | null; hasKey: boolean; keyEnds: string | null; keySetAt: number | null };
export type EndpointInput = { name: string; kind: EndpointKind; baseUrl?: string | null; key?: string };
export type PendingView = { name: string; kind: EndpointKind; what: string; expiresAt: number };

/** How long a change waits for the owner's yes. */
const CONFIRM_MS = 10 * 60_000;
const NAME = /^[a-z][a-z0-9-]{0,31}$/;
const KINDS: EndpointKind[] = ['openai', 'anthropic'];
const KIND_LABEL: Record<EndpointKind, string> = { openai: 'OpenAI', anthropic: 'Anthropic' };

export interface EndpointBook {
  /** The endpoints as model clients, built from the current keys. */
  endpoints(): ModelEndpoint[];
  /** The key of an endpoint, for the one client that makes its own requests (ClaudeModel). */
  configOf(name: string): EndpointConfig | undefined;
  list(): EndpointView[];
  /** Validates and holds a change until confirm or drop; returns what the confirmation message should say, or why it is refused. */
  propose(input: EndpointInput): { ok: true; pending: PendingView; ask: string } | { ok: false; error: string };
  pending(): PendingView | null;
  /** Applies the held change (and writes the file); null when none is held or it expired. */
  confirm(): EndpointView | null;
  drop(): void;
}

const view = (c: EndpointConfig): EndpointView => ({ name: c.name, kind: c.kind, baseUrl: c.baseUrl ?? null, hasKey: c.key.length > 0, keyEnds: c.key.length >= 8 ? c.key.slice(-4) : null, keySetAt: c.keySetAt });

function fromEnv(env: Record<string, string | undefined>): EndpointConfig[] {
  const out: EndpointConfig[] = [];
  if (env.ANTHROPIC_API_KEY) out.push({ name: 'anthropic', kind: 'anthropic', key: env.ANTHROPIC_API_KEY, keySetAt: null, ...(env.BROWSY_ANTHROPIC_BASE_URL ? { baseUrl: env.BROWSY_ANTHROPIC_BASE_URL } : {}) });
  if (env.OPENAI_API_KEY) out.push({ name: 'openai', kind: 'openai', key: env.OPENAI_API_KEY, keySetAt: null, ...(env.OPENAI_BASE_URL ? { baseUrl: env.OPENAI_BASE_URL } : {}) });
  return out;
}

function client(c: EndpointConfig): ModelEndpoint {
  const opts = { name: c.name, apiKey: c.key, ...(c.baseUrl ? { baseUrl: c.baseUrl } : {}) };
  return c.kind === 'anthropic' ? anthropicEndpoint(opts) : openaiEndpoint(opts);
}

/** Opens the book: from `file` when it exists, else from the environment's keys (written to `file` at the first applied change). */
export function openEndpointBook(opts: { env: Record<string, string | undefined>; file?: string; now?: () => number }): EndpointBook {
  const now = opts.now ?? Date.now;
  let configs: EndpointConfig[] = opts.file && existsSync(opts.file) ? (JSON.parse(readFileSync(opts.file, 'utf8')) as { endpoints: EndpointConfig[] }).endpoints : fromEnv(opts.env);
  let clients = configs.map(client);
  let held: { config: EndpointConfig; view: PendingView } | null = null;

  const save = (): void => {
    if (!opts.file) return;
    const tmp = `${opts.file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ endpoints: configs }, null, 2), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, opts.file);
  };
  const live = (): typeof held => (held && held.view.expiresAt > now() ? held : (held = null));

  return {
    endpoints: () => clients,
    configOf: (name) => configs.find((c) => c.name === name),
    list: () => configs.map(view),
    pending: () => live()?.view ?? null,
    propose(input) {
      const name = String(input.name ?? '').trim();
      if (!NAME.test(name)) return { ok: false, error: 'A name is lower-case letters, digits and dashes, such as "openai".' };
      if (!KINDS.includes(input.kind)) return { ok: false, error: 'kind is openai or anthropic.' };
      const was = configs.find((c) => c.name === name);
      if (was && was.kind !== input.kind) return { ok: false, error: `${name} is an ${was.kind} endpoint; a new kind needs a new name.` };
      let baseUrl = was?.baseUrl;
      if (input.baseUrl !== undefined) {
        const text = (input.baseUrl ?? '').trim();
        if (text && !/^https:\/\/[^\s]+$/.test(text) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(text)) return { ok: false, error: 'A base address is https://… (or http://localhost for a local proxy).' };
        baseUrl = text || undefined;
      }
      const key = input.key?.trim();
      if (key !== undefined && key !== '' && (key.length < 8 || /\s/.test(key))) return { ok: false, error: 'That does not look like a key.' };
      if (!was && !key) return { ok: false, error: 'A new endpoint needs its key.' };
      const keyChanged = key !== undefined && key !== '' && key !== was?.key;
      const baseChanged = (baseUrl ?? '') !== (was?.baseUrl ?? '');
      if (was && !keyChanged && !baseChanged) return { ok: false, error: 'Nothing changed.' };
      const what = !was ? 'endpoint added' : keyChanged && baseChanged ? 'key and base address changed' : keyChanged ? 'key changed' : 'base address changed';
      const config: EndpointConfig = { name, kind: input.kind, key: keyChanged ? key! : (was?.key ?? ''), keySetAt: keyChanged ? now() : (was?.keySetAt ?? null), ...(baseUrl ? { baseUrl } : {}) };
      held = { config, view: { name, kind: input.kind, what, expiresAt: now() + CONFIRM_MS } };
      return { ok: true, pending: held.view, ask: `${KIND_LABEL[input.kind]} ${what} from the panel (${name}). Reply yes to apply.` };
    },
    confirm() {
      const change = live();
      if (!change) return null;
      held = null;
      configs = [...configs.filter((c) => c.name !== change.config.name), change.config];
      clients = configs.map(client);
      save();
      return view(change.config);
    },
    drop() {
      held = null;
    },
  };
}

/** A router over the book: each call goes to the endpoint as the book has it now, so an applied key is used at once. */
export function bookRouter(book: EndpointBook): ModelRouter {
  return {
    endpoints: () => book.endpoints().map((e) => ({ name: e.name, kind: e.kind, contextTokens: e.contextTokens })),
    complete(choice, req) {
      const endpoint = book.endpoints().find((e) => e.name === choice.endpoint);
      if (!endpoint) return Promise.reject(new Error(`Unknown model endpoint "${choice.endpoint}". Configured: ${book.endpoints().map((e) => e.name).join(', ') || 'none'}.`));
      return endpoint.complete(choice.model, req);
    },
  };
}
