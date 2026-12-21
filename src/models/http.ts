import type { ModelRequest } from '../contracts.ts';

/**
 * ModelRequest has no way to force or forbid tool use, and the judge needs a forced call.
 * Callers that need it pass this wider request; both endpoints honour it. Absent means "auto".
 */
export type ToolChoice = 'auto' | 'none' | { name: string };
export type ChoiceRequest = ModelRequest & { toolChoice?: ToolChoice };

export const toolChoiceOf = (req: ModelRequest): ToolChoice => (req as ChoiceRequest).toolChoice ?? 'auto';

const RETRIES = 2;
const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

/** POST JSON, retrying 429 and 5xx. Errors name the endpoint and status, never the key. */
export async function postJson(opts: {
  label: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
  secret: string;
  signal?: AbortSignal;
}): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(opts.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...opts.headers },
      body: JSON.stringify(opts.body),
      signal: opts.signal,
    });
    if (response.ok) return response.json();
    const text = await response.text().catch(() => '');
    const retryable = response.status === 429 || response.status >= 500;
    if (retryable && attempt < RETRIES) {
      const after = Number(response.headers.get('retry-after'));
      await sleep(Number.isFinite(after) && after > 0 ? Math.min(after * 1000, 5000) : 400 * 2 ** attempt, opts.signal);
      continue;
    }
    const flat = text.replace(/\s+/g, ' ');
    const excerpt = (opts.secret ? flat.split(opts.secret).join('***') : flat).slice(0, 200);
    throw new Error(`${opts.label}: HTTP ${response.status}${excerpt ? `: ${excerpt}` : ''}`);
  }
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
