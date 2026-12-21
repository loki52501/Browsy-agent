/** The read API over HTTP. Every answer goes through ./parse.ts before a screen sees it. */
import { parseRunning, parseSpanDetail, parseTraceDetail, parseTraces } from "./parse.ts";
import type { Api } from "./types.ts";

function qs(params: object): string {
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") s.set(k, String(v));
  const out = s.toString();
  return out ? `?${out}` : "";
}

async function get<T>(url: string, parse: (json: unknown) => T): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url);
  } catch {
    throw new Error("The service did not answer. Check that it is running on this port.");
  }
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    throw new Error(`${url} did not answer with JSON (status ${res.status}). Is monitoring on (MONITOR=on)?`);
  }
  if (!res.ok) throw new Error((json as { error?: string } | null)?.error ?? `${url} answered ${res.status}`);
  return parse(json);
}

const base = "/monitor/api";
const enc = encodeURIComponent;

export const api: Api = {
  traces: (query) => get(`${base}/traces${qs(query)}`, parseTraces),
  trace: (id) => get(`${base}/traces/${enc(id)}`, parseTraceDetail),
  span: (id) => get(`${base}/spans/${enc(id)}`, parseSpanDetail),
  // The last minute only: the answer wanted is what is open now, not the range's totals.
  running: () => get(`${base}/overview${qs({ from: Date.now() - 60_000, to: Date.now() + 60_000 })}`, parseRunning),
};
