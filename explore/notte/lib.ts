// Shared helpers for the Notte probes. Every value written out goes through mask().
import { mkdirSync, appendFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
process.loadEnvFile(join(here, '..', '..', '.env'));
export const KEY = process.env.NOTTE_API_KEY ?? '';
if (!KEY) throw new Error('NOTTE_API_KEY missing');
export const BASE = 'https://api.notte.cc';
export const OUT = join(here, 'out');
mkdirSync(OUT, { recursive: true });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const extraSecrets: string[] = [];
export const addSecret = (s: string): void => {
  if (s) extraSecrets.push(s);
};

function maskUrl(u: string): string {
  let url: URL;
  try {
    url = new URL(u);
  } catch {
    return u;
  }
  for (const [k, v] of [...url.searchParams]) url.searchParams.set(k, `<masked:${v.length}>`);
  url.pathname = url.pathname
    .split('/')
    .map((seg) => (seg.length >= 20 && !UUID.test(seg) ? `<masked:${seg.length}>` : seg))
    .join('/');
  if (url.username || url.password) {
    url.username = 'user';
    url.password = '<masked>';
  }
  return decodeURI(url.toString());
}

export function maskString(s: string): string {
  let out = s.split(KEY).join('<NOTTE_KEY>');
  for (const sec of extraSecrets) out = out.split(sec).join('<secret>');
  out = out.replace(/\b(?:wss?|https?):\/\/[^\s"'<>]+/g, (m) => maskUrl(m));
  out = out.replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, '<jwt>');
  return out;
}

// Keys whose string values are credentials or personal data, whatever they look like.
const SECRET_KEYS = /^(token|jwt|password|secret|value_secret|api_key|access_token|refresh_token|cookie_value|owner_user_id|oid|slug|internal_email)$/i;

export function mask<T>(v: T): T {
  if (typeof v === 'string') return maskString(v) as T;
  if (Array.isArray(v)) return v.map(mask) as T;
  if (v && typeof v === 'object')
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, typeof x === 'string' && SECRET_KEYS.test(k) ? `<masked:${x.length}>` : mask(x)])) as T;
  return v;
}

/** Field name -> type (recursive, arrays show the first element), for recording wire shapes. */
export function shape(v: unknown, depth = 0): unknown {
  if (v === null) return 'null';
  if (Array.isArray(v)) return v.length ? [shape(v[0], depth + 1), `(len ${v.length})`] : ['(empty)'];
  if (typeof v === 'object') return depth > 6 ? 'object' : Object.fromEntries(Object.entries(v as object).map(([k, x]) => [k, shape(x, depth + 1)]));
  return typeof v;
}

export type Call = { status: number; ms: number; body: any; text: string };

export async function api(method: string, path: string, body?: unknown, opts: { log?: string; key?: string } = {}): Promise<Call> {
  const t0 = performance.now();
  const res = await fetch(BASE + path, {
    method,
    headers: { authorization: `Bearer ${opts.key ?? KEY}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const ms = Math.round(performance.now() - t0);
  let parsed: any = undefined;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* not json */
  }
  const entry = { at: new Date().toISOString(), method, path, request: body, status: res.status, ms, response: parsed ?? text.slice(0, 2000) };
  if (opts.log) appendFileSync(join(OUT, `${opts.log}.jsonl`), JSON.stringify(mask(entry)) + '\n');
  return { status: res.status, ms, body: parsed, text };
}

export function save(name: string, data: unknown): void {
  writeFileSync(join(OUT, name), typeof data === 'string' ? maskString(data) : JSON.stringify(mask(data), null, 2));
}

export function print(label: string, data: unknown): void {
  console.log(`== ${label}`);
  console.log(typeof data === 'string' ? maskString(data) : JSON.stringify(mask(data), null, 2));
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
