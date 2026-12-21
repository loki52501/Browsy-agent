// Notte cloud browsers over the REST API at https://api.notte.cc (docs: Sessions API, CDP and Playwright).
import type { BrowserProvider } from '../contracts.ts';
import { cdpSession } from './session.ts';

const POINTER_COLOR = '#7F77DD';

const excerpt = (text: string, secret: string): string => {
  const flat = text.replace(/\s+/g, ' ');
  return (secret ? flat.split(secret).join('***') : flat).slice(0, 200);
};

export function notteBrowser(opts: { apiKey: string; baseUrl?: string; pointer?: boolean; proxies?: boolean; onSession?: (sessionId: string) => void }): BrowserProvider {
  const base = (opts.baseUrl ?? 'https://api.notte.cc').replace(/\/+$/, '');
  const auth = { authorization: `Bearer ${opts.apiKey}` };
  return {
    name: 'notte',
    async open(signal?: AbortSignal, session?: { label?: string }) {
      // Defaults are 3 idle minutes and 15 in all; a task that waits on the person needs longer.
      const response = await fetch(`${base}/sessions/start`, {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json' },
        // Proxies are on by default at Notte and billed per GB; they also slow every page. Off unless asked for.
        body: JSON.stringify({ idle_timeout_minutes: 30, max_duration_minutes: 120, proxies: opts.proxies ?? false }),
        signal,
      });
      if (!response.ok) {
        throw new Error(`Notte: could not start a browser session: HTTP ${response.status}: ${excerpt(await response.text().catch(() => ''), opts.apiKey)}`);
      }
      const body = (await response.json()) as { session_id?: unknown; cdp_url?: unknown; viewer_url?: unknown };
      if (typeof body.session_id !== 'string') throw new Error('Notte: the start response had no session_id.');
      const sessionId = body.session_id;
      // The id is the only handle to the replay video, steps and files after the browser stops.
      opts.onSession?.(sessionId);
      const stop = async (): Promise<void> => {
        await fetch(`${base}/sessions/${encodeURIComponent(sessionId)}/stop`, { method: 'DELETE', headers: auth }).catch(() => undefined);
      };
      if (typeof body.cdp_url !== 'string' || !body.cdp_url) {
        await stop();
        throw new Error('Notte: the start response had no cdp_url.');
      }
      return cdpSession({
        cdpUrl: body.cdp_url,
        liveViewUrl: typeof body.viewer_url === 'string' ? body.viewer_url : undefined,
        onClose: stop,
        ...(opts.pointer === false ? {} : { pointer: { label: session?.label ?? 'Browsy', color: POINTER_COLOR } }),
      });
    },
  };
}
