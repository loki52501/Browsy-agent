// Probe helpers for smol cloud. Raw fetch, every call logged with the key masked.
import { appendFileSync, mkdirSync } from "node:fs";

process.loadEnvFile(new URL("../../.env", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));

const KEY = process.env.SMOLMACHINES_API_KEY ?? "";
export const BASE = (process.env.SMOLMACHINES_BASE_URL ?? "https://api.smolmachines.com").replace(/\/$/, "");
if (!KEY) throw new Error("SMOLMACHINES_API_KEY missing");

const OUT = new URL("./out/", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
mkdirSync(OUT, { recursive: true });

export const LABEL = { owner: "browsy-explore" };

export function mask(s: string): string {
  return s.split(KEY).join("smk_***MASKED***").replace(/smk_[A-Za-z0-9_-]{8,}/g, "smk_***");
}

export type Res = { status: number; ms: number; headers: Record<string, string>; body: any; text: string };

export async function call(method: string, path: string, opts: { json?: unknown; body?: BodyInit; headers?: Record<string, string>; log?: string; quiet?: boolean } = {}): Promise<Res> {
  const headers: Record<string, string> = { authorization: `Bearer ${KEY}`, ...(opts.headers ?? {}) };
  let body = opts.body;
  if (opts.json !== undefined) { headers["content-type"] = "application/json"; body = JSON.stringify(opts.json); }
  const t0 = performance.now();
  const r = await fetch(BASE + path, { method, headers, body });
  const text = await r.text();
  const ms = Math.round(performance.now() - t0);
  let parsed: any = text;
  try { parsed = text ? JSON.parse(text) : null; } catch {}
  const h: Record<string, string> = {};
  for (const k of ["content-type", "x-request-id", "retry-after", "location"]) { const v = r.headers.get(k); if (v) h[k] = v; }
  const res = { status: r.status, ms, headers: h, body: parsed, text };
  const rec = { at: new Date().toISOString(), method, path, req: opts.json ?? (body ? `<${typeof body === "string" ? body.length : "binary"} bytes>` : undefined), status: r.status, ms, headers: h, res: parsed };
  if (opts.log) appendFileSync(OUT + opts.log + ".jsonl", mask(JSON.stringify(rec)) + "\n");
  if (!opts.quiet) console.log(mask(`${method} ${path} -> ${r.status} ${ms}ms`));
  return res;
}

// field -> type map, one level of nesting into objects, first element of arrays.
export function shape(v: any, depth = 0): any {
  if (v === null) return "null";
  if (Array.isArray(v)) return v.length ? [shape(v[0], depth + 1)] : "[]";
  if (typeof v === "object") {
    if (depth > 3) return "object";
    const o: Record<string, any> = {};
    for (const [k, x] of Object.entries(v)) o[k] = shape(x, depth + 1);
    return o;
  }
  return typeof v;
}

export const show = (x: unknown) => console.log(mask(JSON.stringify(x, null, 2)));
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function waitState(id: string, want: (m: any) => boolean, timeoutMs = 120_000, log?: string) {
  const t0 = performance.now();
  while (performance.now() - t0 < timeoutMs) {
    const r = await call("GET", `/v1/machines/${id}`, { quiet: true, log });
    if (r.status === 200 && want(r.body)) return { m: r.body, ms: Math.round(performance.now() - t0) };
    await sleep(250);
  }
  throw new Error(`timeout waiting on ${id}`);
}

// Every probe calls this first: a dead key stops the run before anything is created.
export async function preflight(log: string) {
  const r = await call("GET", "/v1/machines?label=owner=browsy-explore", { log });
  if (r.status !== 200) {
    console.error(`preflight failed: ${r.status} ${r.body?.code ?? ""} ${r.body?.detail ?? ""}`);
    process.exit(2);
  }
  return r.body;
}

export const SMALL = { cpus: 1, memoryMb: 256 };
// `blocked` cannot pull an image that is not cached on the node; an allow list folds the image registry in.
export const ONE_HOST = { mode: "allowCidrs", hosts: ["example.com"] };

export async function create(body: Record<string, unknown>, log: string) {
  const r = await call("POST", "/v1/machines", { json: { ttlSeconds: 900, labels: LABEL, resources: SMALL, ...body }, log });
  if (r.status >= 300) { show(r.body); throw new Error(`create failed ${r.status}`); }
  return { m: r.body, ms: r.ms };
}

export async function exec(id: string, json: Record<string, unknown>, log: string) {
  return call("POST", `/v1/machines/${id}/exec?output=text`, { json, log });
}

export async function destroy(id: string, log?: string) {
  let d = await call("DELETE", `/v1/machines/${id}?includeUsage=true`, { log });
  if (d.status === 409) {
    await call("POST", `/v1/machines/${id}/stop`, { log });
    d = await call("DELETE", `/v1/machines/${id}?includeUsage=true`, { log });
  }
  return { del: d.status, ms: d.ms, usage: d.body };
}
