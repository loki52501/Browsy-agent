// The browser's tap: opening and closing a session are `engine` spans (provider, session id, proxies),
// and each command on it (act, observe) is an `engine` span too. Commands under 25 ms are counted,
// not stored. The provider is wrapped from outside, so browser/ never sees this. Ported from
// CATScan's engine tap; Browsy's session has three commands instead of thirty.
import type { LiveBrowsers } from '../liveBrowsers.ts';
import type { Action, ActResult, BrowserProvider, BrowserSession, Observation } from '../../contracts.ts';
import { browserWhere, siteOf } from '../model.ts';
import type { Attrs, Telemetry } from '../Telemetry.ts';

/** `attrs` are what the caller knows of the provider (proxies on or off); the provider tells its own session id with telemetry.annotate. */
export function traceBrowser(provider: BrowserProvider, telemetry: Telemetry, attrs: Attrs = {}, opts: { minMs?: number; live?: LiveBrowsers } = {}): BrowserProvider {
  const minMs = opts.minMs ?? 25;
  return {
    name: provider.name,
    open(signal, sessionOpts) {
      return telemetry.span({ kind: 'engine', name: 'open', attrs: { provider: provider.name, ...attrs } }, async (span) => {
        const session = await provider.open(signal, sessionOpts);
        span.set({ where: browserWhere(provider.name, session.sessionId), ...(session.sessionId ? { sessionId: session.sessionId } : {}) });
        if (session.sessionId) opts.live?.add(session.sessionId, session);
        return traceSession(session, telemetry, provider.name, minMs, opts.live);
      });
    },
  };
}

function traceSession(session: BrowserSession, telemetry: Telemetry, provider: string, minMs: number, live?: LiveBrowsers): BrowserSession {
  let site: string | null = null;
  const where = browserWhere(provider, session.sessionId);
  return {
    liveViewUrl: session.liveViewUrl,
    ...(session.sessionId ? { sessionId: session.sessionId } : {}),
    ...(session.screencast ? { screencast: session.screencast.bind(session) } : {}),
    ...(session.solveCaptcha ? { solveCaptcha: session.solveCaptcha.bind(session) } : {}),
    ...(session.liveLink ? { liveLink: session.liveLink.bind(session) } : {}),
    ...(session.payments ? { payments: session.payments } : {}),
    ...(session.vaultFill ? { vaultFill: session.vaultFill.bind(session) } : {}),
    observe(): Promise<Observation> {
      return telemetry.span({ kind: 'engine', name: 'observe', site, minMs, attrs: { where } }, async (span) => {
        const page = await session.observe();
        site = siteOf(page.url);
        span.update({ site });
        span.set({ elements: page.elements.length, textChars: page.text.length, tabs: page.tabCount });
        return page;
      });
    },
    act(action: Action): Promise<ActResult> {
      const target = action.tool === 'navigate' ? siteOf(action.url) : site;
      return telemetry.span({ kind: 'engine', name: 'act', site: target, minMs, attrs: { action: action.tool, where } }, async (span) => {
        const result = await session.act(action);
        if (!result.ok) span.status('error', result.errorClass);
        return result;
      });
    },
    close(): Promise<void> {
      if (session.sessionId) live?.remove(session.sessionId);
      return telemetry.span({ kind: 'engine', name: 'close', attrs: { provider, where } }, () => session.close());
    },
  };
}
