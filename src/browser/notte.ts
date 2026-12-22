// Notte cloud browsers over the REST API at https://api.notte.cc (docs: Sessions API, CDP and Playwright).
import type { OpenOptions, PaymentState, Payments, VaultField } from '../contracts.ts';
import { saveReplay } from './replay.ts';
import type { PageProvider } from './page.ts';
import { cdpSession } from './session.ts';

const POINTER_COLOR = '#7F77DD';

const excerpt = (text: string, secret: string): string => {
  const flat = text.replace(/\s+/g, ' ');
  return (secret ? flat.split(secret).join('***') : flat).slice(0, 200);
};

export type NotteSession = { sessionId: string; cdpUrl: string; viewerUrl?: string; stop(): Promise<void> };

/** A fresh Notte browser with no profile, and with `vaultId` that vault's logins: its CDP address, for this process or another machine. */
export async function startNotteSession(opts: { apiKey: string; baseUrl?: string; proxies?: boolean; vaultId?: string; signal?: AbortSignal }): Promise<NotteSession> {
  const base = (opts.baseUrl ?? 'https://api.notte.cc').replace(/\/+$/, '');
  const auth = { authorization: `Bearer ${opts.apiKey}` };
  // Defaults are 3 idle minutes and 15 in all; a task that waits on the person needs longer.
  const response = await fetch(`${base}/sessions/start`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    // Proxies are on by default at Notte and billed per GB; they also slow every page. Off unless asked for.
    body: JSON.stringify({ idle_timeout_minutes: 30, max_duration_minutes: 120, proxies: opts.proxies ?? false, ...(opts.vaultId ? { vault_id: opts.vaultId } : {}) }),
    signal: opts.signal,
  });
  if (!response.ok) {
    throw new Error(`Notte: could not start a browser session: HTTP ${response.status}: ${excerpt(await response.text().catch(() => ''), opts.apiKey)}`);
  }
  const body = (await response.json()) as { session_id?: unknown; cdp_url?: unknown; viewer_url?: unknown };
  if (typeof body.session_id !== 'string') throw new Error('Notte: the start response had no session_id.');
  const sessionId = body.session_id;
  const stop = async (): Promise<void> => {
    await fetch(`${base}/sessions/${encodeURIComponent(sessionId)}/stop`, { method: 'DELETE', headers: auth }).catch(() => undefined);
  };
  if (typeof body.cdp_url !== 'string' || !body.cdp_url) {
    await stop();
    throw new Error('Notte: the start response had no cdp_url.');
  }
  return { sessionId, cdpUrl: body.cdp_url, ...(typeof body.viewer_url === 'string' ? { viewerUrl: body.viewer_url } : {}), stop };
}

/** How long the captcha tool keeps asking while a solve runs (the SDK's default wait). */
/** The challenges Notte's guide says it solves, most likely on ticket sites first. */
const CAPTCHA_TYPES = ['press&hold', 'cloudflare', 'recaptcha', 'hcaptcha'] as const;
const CAPTCHA_WAIT_MS = 180_000;

export function notteBrowser(opts: {
  apiKey: string;
  baseUrl?: string;
  pointer?: boolean;
  /** Notte's proxies for each new browser: read at every open, so the Settings switch applies to the next browser. */
  proxies?: boolean | (() => boolean);
  onSession?: (sessionId: string) => void;
  /** Where each session's replay video is saved once it has stopped (src/browser/replay.ts). Absent: none is kept. */
  replayDir?: string;
  /** Stripe Link through Notte: test until the owner sets live (BROWSY_PAYMENT_MODE=live). */
  paymentMode?: 'test' | 'live';
  /** The vault of the person a browser serves (notteVault.ts): logins put in it are found at fill time, even after the start. */
  vaultFor?: (chatId: number) => Promise<string>;
}): PageProvider {
  return {
    name: 'notte',
    async open(signal?: AbortSignal, session?: OpenOptions) {
      const vaultId = session?.chatId !== undefined && opts.vaultFor ? await opts.vaultFor(session.chatId) : undefined;
      const started = await startNotteSession({ apiKey: opts.apiKey, baseUrl: opts.baseUrl, proxies: typeof opts.proxies === 'function' ? opts.proxies() : opts.proxies, ...(vaultId ? { vaultId } : {}), signal });
      // The id is the only handle to the replay video, steps and files after the browser stops.
      opts.onSession?.(started.sessionId);
      // The viewer_url is an interactive capability (it can drive and close the browser): it is never kept,
      // recorded or shown. liveLink fetches a fresh one only to send to the person's own chat on a hand-over.
      // The session id is what CATScan uses, for the lane and the replay.
      const page = await cdpSession({
        cdpUrl: started.cdpUrl,
        sessionId: started.sessionId,
        onClose: async () => {
          await started.stop();
          // In the background: the replay is ready some seconds after the stop, and closing does not wait for it.
          if (opts.replayDir) void saveReplay({ apiKey: opts.apiKey, ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}), sessionId: started.sessionId, dir: opts.replayDir }).catch(() => undefined);
        },
        ...(opts.pointer === false ? {} : { pointer: { label: session?.label ?? 'Browsy', color: POINTER_COLOR } }),
      });
      return Object.assign(page, notteSessionApi({ apiKey: opts.apiKey, ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}), sessionId: started.sessionId, ...(opts.paymentMode ? { paymentMode: opts.paymentMode } : {}) }));
    },
  };
}

/** The Notte session API calls a worker's browser needs beside CDP: asking for a CAPTCHA solve, and a fresh live link. */
export function notteSessionApi(opts: { apiKey: string; baseUrl?: string; sessionId: string; waitMs?: number; paymentMode?: 'test' | 'live' }) {
  const base = (opts.baseUrl ?? 'https://api.notte.cc').replace(/\/+$/, '');
  const headers = { authorization: `Bearer ${opts.apiKey}`, 'content-type': 'application/json' };
  const at = `${base}/sessions/${encodeURIComponent(opts.sessionId)}`;
  return {
        // Notte solves CAPTCHAs in the background, but only its own actions wait for that; ours go over CDP.
        // captcha_solve asks for it, and is asked again while a solve is still running, for up to 3 minutes.
        async solveCaptcha(captchaType?: string) {
          const until = Date.now() + (opts.waitMs ?? CAPTCHA_WAIT_MS);
          // Notte's auto-detection misses some challenges ("captcha_not_found" at once, as on Fandango's):
          // then each type Notte's guide says it solves is tried in turn, each for a share of the wait.
          const types = captchaType ? [captchaType] : [undefined, ...CAPTCHA_TYPES];
          let last = { solved: false, message: 'Notte found no challenge it could solve.', code: null as string | null };
          for (const [i, type] of types.entries()) {
            const share = Math.min(until, Date.now() + Math.max(5000, (until - Date.now()) / (types.length - i)));
            for (;;) {
              const res = await fetch(`${at}/page/execute`, { method: 'POST', headers, body: JSON.stringify({ type: 'captcha_solve', ...(type ? { captcha_type: type } : {}) }) }).catch(() => null);
              const body = (res ? await res.json().catch(() => null) : null) as { success?: unknown; message?: unknown; code?: unknown; captcha?: { state?: unknown; retry_after_ms?: unknown } } | null;
              const state = typeof body?.captcha?.state === 'string' ? body.captcha.state : null;
              const solved = body?.success === true;
              const pending = !solved && state !== null && !['solved', 'failed', 'rejected', 'unsupported'].includes(state);
              if (!pending || Date.now() >= share) {
                const message = typeof body?.message === 'string' ? body.message : res ? `Notte answered ${res.status}.` : 'Notte could not be reached.';
                last = { solved, message: excerpt(message, opts.apiKey), code: typeof body?.code === 'string' ? body.code : null };
                break;
              }
              await new Promise((resolve) => setTimeout(resolve, Math.min(5000, Math.max(500, Number(body?.captcha?.retry_after_ms) || 1000))));
            }
            // Solved, or the site rejected an answer (Notte: start again rather than retry on this page): stop here.
            if (last.solved || last.code === 'captcha_rejected' || Date.now() >= until) return last;
          }
          return last;
        },
        payments: nottePayments({ at, base, headers, mode: opts.paymentMode ?? 'test', apiKey: opts.apiKey }),
        async vaultFill(field: VaultField, selector: string) {
          return execute(at, headers, opts.apiKey, { type: 'fill', selector, value: LOGIN_PLACEHOLDER[field] });
        },
        async liveLink() {
          // A fresh viewer link each time: it lasts about 15 minutes, and is never kept.
          const res = await fetch(at, { headers }).catch(() => null);
          const body = (res && res.ok ? await res.json().catch(() => null) : null) as { viewer_url?: unknown } | null;
          return typeof body?.viewer_url === 'string' ? body.viewer_url : null;
        },
      };
}

/** One of Notte's own actions on the page; ok when Notte says it ran. */
async function execute(at: string, headers: Record<string, string>, apiKey: string, action: Record<string, unknown>): Promise<{ ok: boolean; message: string }> {
  const res = await fetch(`${at}/page/execute`, { method: 'POST', headers, body: JSON.stringify(action) }).catch(() => null);
  const body = (res ? await res.json().catch(() => null) : null) as { success?: unknown; action_executed?: unknown; message?: unknown; code?: unknown } | null;
  const ok = body?.success === true && body.action_executed !== false;
  return { ok, message: excerpt(String(body?.message ?? body?.code ?? (res ? res.status : 'unreachable')), apiKey) };
}

/**
 * Notte's vault placeholders for a login (notte_core/credentials, docs/explore/notte.md section 6): a fill
 * whose value is exactly one gets the vault's value for the page's site, inside the browser.
 */
const LOGIN_PLACEHOLDER: Record<VaultField, string> = { email: 'user@example.org', username: 'cooljohnny1567', password: 'mycoolpassword', mfa: '999779' };

/** Notte's vault placeholders for a card (notte_core/credentials): a fill whose value is exactly one gets the stored card value in the browser. */
const CARD_PLACEHOLDER = { number: '4242 4242 4242 4242', holder: 'John Doe', expiry: '[CardExpirationPlaceholder]', cvv: '[CardCVVPlaceholder]' } as const;
const CARD_AUTOCOMPLETE = { number: 'cc-number', holder: 'cc-name', expiry: 'cc-exp', cvv: 'cc-csc' } as const;

type PaymentBody = { id?: unknown; status?: unknown; approval_url?: unknown; connection_url?: unknown; connection_phrase?: unknown; error_code?: unknown };
const text = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const stateOf = (b: PaymentBody | null): PaymentState => ({ id: text(b?.id) ?? '', status: text(b?.status) ?? 'unknown', approvalUrl: text(b?.approval_url), connectionUrl: text(b?.connection_url), errorCode: text(b?.error_code) });

/** Notte's payments API (Stripe Link) for one session: https://docs.notte.cc/docs/reference/api/payments. */
function nottePayments(o: { at: string; base: string; headers: Record<string, string>; mode: 'test' | 'live'; apiKey: string }): Payments {
  const call = async (url: string, init: RequestInit = {}): Promise<PaymentBody | null> => {
    const res = await fetch(url, { ...init, headers: { ...o.headers, ...(init.headers ?? {}) } });
    const body = (await res.json().catch(() => null)) as (PaymentBody & { message?: unknown; detail?: unknown }) | null;
    if (!res.ok) throw new Error(`Notte payments: HTTP ${res.status}: ${excerpt(String(body?.message ?? body?.detail ?? body?.error_code ?? ''), o.apiKey)}`);
    return body;
  };
  const link = (b: PaymentBody | null) => ({ status: text(b?.status) ?? 'unknown', connectionUrl: text(b?.connection_url), phrase: text(b?.connection_phrase) });
  return {
    mode: o.mode,
    connection: async () => link(await call(`${o.base}/payments/connection?mode=${o.mode}`)),
    connect: async () => link(await call(`${o.base}/payments/connect`, { method: 'POST', body: JSON.stringify({ mode: o.mode }) })),
    request: async (p) =>
      stateOf(
        await call(`${o.at}/payments`, {
          method: 'POST',
          headers: { 'idempotency-key': p.idempotencyKey },
          body: JSON.stringify({ amount: p.amount, currency: p.currency, merchant_url: p.merchantUrl, merchant_name: p.merchantName, description: p.description, mode: o.mode }),
        }),
      ),
    get: async (id) => stateOf(await call(`${o.base}/payments/${encodeURIComponent(id)}`)),
    fillCard: (field) => execute(o.at, o.headers, o.apiKey, { type: 'fill', selector: `input[autocomplete="${CARD_AUTOCOMPLETE[field]}"]`, value: CARD_PLACEHOLDER[field] }),
  };
}
