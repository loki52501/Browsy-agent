// Shared helpers for the TraceRoot probes. Loads the key from the project .env and never prints it.
import { appendFileSync } from 'node:fs';

process.loadEnvFile('F:/browsy_agent_1/.env');
const KEY = process.env.TRACEROOT_API_KEY ?? '';
if (!KEY) throw new Error('TRACEROOT_API_KEY missing');

export const BASE = 'https://app.traceroot.ai/api/v1/public';
const LOG = 'F:/browsy_agent_1/explore/traceroot/calls.log';

/** Replaces the key, and anything shaped like a tr- key, with a mask. */
export function mask(s: string): string {
  return s.split(KEY).join('tr-****').replace(/tr-[0-9a-f]{8}-[0-9a-f-]{27,}/gi, 'tr-****');
}

export type Res = { status: number; ms: number; headers: Record<string, string>; body: unknown; text: string };

export async function call(method: string, path: string, opts: { json?: unknown; raw?: Uint8Array; contentType?: string; headers?: Record<string, string> } = {}): Promise<Res> {
  const headers: Record<string, string> = { Authorization: `Bearer ${KEY}`, ...opts.headers };
  let body: BodyInit | undefined;
  if (opts.json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(opts.json); }
  if (opts.raw) { headers['Content-Type'] = opts.contentType ?? 'application/x-protobuf'; body = opts.raw; }
  const t0 = performance.now();
  const r = await fetch(BASE + path, { method, headers, body });
  const text = await r.text();
  const ms = Math.round(performance.now() - t0);
  let parsed: unknown = text;
  try { parsed = JSON.parse(text); } catch {}
  const h: Record<string, string> = {};
  r.headers.forEach((v, k) => { if (/ratelimit|retry|content-type|x-request/i.test(k)) h[k] = v; });
  appendFileSync(LOG, mask(`\n### ${new Date().toISOString()} ${method} ${path} -> ${r.status} (${ms} ms)\n${JSON.stringify(h)}\n${text.slice(0, 4000)}\n`));
  return { status: r.status, ms, headers: h, body: parsed, text };
}

export function show(label: string, r: Res, max = 3000) {
  console.log(mask(`--- ${label}: ${r.status} in ${r.ms} ms ${JSON.stringify(r.headers)}\n${JSON.stringify(r.body, null, 1).slice(0, max)}`));
}
