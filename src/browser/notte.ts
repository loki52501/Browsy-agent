// Notte cloud browsers over the REST API at https://api.notte.cc (docs: Sessions API, CDP and Playwright).
import { saveReplay } from './replay.ts';
import type { PageProvider } from './page.ts';
import { cdpSession } from './session.ts';

const POINTER_COLOR = '#7F77DD';

const excerpt = (text: string, secret: string): string => {
  const flat = text.replace(/\s+/g, ' ');
  return (secret ? flat.split(secret).join('***') : flat).slice(0, 200);
};

export type NotteSession = { sessionId: string; cdpUrl: string; viewerUrl?: string; stop(): Promise<void> };

/** A fresh Notte browser with no profile and no vault: its CDP address, for this process or another machine. */
export async function startNotteSession(opts: { apiKey: string; baseUrl?: string; proxies?: boolean; signal?: AbortSignal }): Promise<NotteSession> {
  const base = (opts.baseUrl ?? 'https://api.notte.cc').replace(/\/+$/, '');
  const auth = { authorization: `Bearer ${opts.apiKey}` };
  // Defaults are 3 idle minutes and 15 in all; a task that waits on the person needs longer.
  const response = await fetch(`${base}/sessions/start`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    // Proxies are on by default at Notte and billed per GB; they also slow every page. Off unless asked for.
    body: JSON.stringify({ idle_timeout_minutes: 30, max_duration_minutes: 120, proxies: opts.proxies ?? false }),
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

export function notteBrowser(opts: {
  apiKey: string;
  baseUrl?: string;
  pointer?: boolean;
  proxies?: boolean;
  onSession?: (sessionId: string) => void;
  /** Where each session's replay video is saved once it has stopped (src/browser/replay.ts). Absent: none is kept. */
  replayDir?: string;
}): PageProvider {
  return {
    name: 'notte',
    async open(signal?: AbortSignal, session?: { label?: string }) {
      const started = await startNotteSession({ apiKey: opts.apiKey, baseUrl: opts.baseUrl, proxies: opts.proxies, signal });
      // The id is the only handle to the replay video, steps and files after the browser stops.
      opts.onSession?.(started.sessionId);
      // The viewer_url is an interactive capability (it can drive and close the browser): it is never kept,
      // recorded or shown. The session id is what CATScan uses, for the lane and the replay.
      return cdpSession({
        cdpUrl: started.cdpUrl,
        sessionId: started.sessionId,
        onClose: async () => {
          await started.stop();
          // In the background: the replay is ready some seconds after the stop, and closing does not wait for it.
          if (opts.replayDir) void saveReplay({ apiKey: opts.apiKey, ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}), sessionId: started.sessionId, dir: opts.replayDir }).catch(() => undefined);
        },
        ...(opts.pointer === false ? {} : { pointer: { label: session?.label ?? 'Browsy', color: POINTER_COLOR } }),
      });
    },
  };
}
