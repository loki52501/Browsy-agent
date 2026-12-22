import { aimWithin, pagePointer, pathBetween, travelMs } from './pointer.ts';
import type { Point, PointerStyle } from './pointer.ts';
import { createHash } from 'node:crypto';
import type { Observation, PageElement, ScreenFrame } from '../contracts.ts';
import { CdpError, connectCdp } from './cdp.ts';
import type { CdpClient } from './cdp.ts';
import { pageClearRest, pageFind, pageHtml, humanCheck, pageLib, pageObserve, pagePoint, pageRefind, pageSelectContents, pageSelectOption, pageSetFiles, pageSetValue, pageText, pageTouch } from './inpage.ts';
import type { PageLib } from './inpage.ts';
import { parseKeys } from './keys.ts';
import type { KeyPress } from './keys.ts';
import type { PageAction, PageRead, PageResult, PageSession, Region, SavedResponse, Shot, TabInfo } from './page.ts';
import { onSite } from '../recipes/check.ts';

const TEXT_CAP = 6000;
const ELEMENT_CAP = 150;
const JS_RESULT_CAP = 4000;
const NAV_TIMEOUT_MS = 15_000;
const SETTLE_MS = 2000;
const SETTLE_LOADING_MS = 10_000;
const MAX_WAIT_S = 30;
/** How often wait looks at the page, and how long the page must stay the same to count as quiet. */
const WAIT_POLL_MS = 250;
const WAIT_QUIET_MS = 500;
/** What a waiting room says: there wait takes the whole time asked, since leaving early can lose the place. */
const QUEUE_TEXT = /waiting room|you(?: are|'re|’re) (?:now )?in (?:the )?(?:line|queue)|your (?:place|position|number) in (?:the )?(?:line|queue)|queue-it|estimated wait(?:ing)? time|you are in a queue/i;
const FIND_CAP = 20;
const FIND_MAX = 500;
/** How many times save_page scrolls to the end before it takes the page as it is, and the pause after each. */
const HTML_SCROLLS = 60;
const HTML_GROW_MS = 1500;
/** The most real mouse moves along one pointer path: enough that the page feels a hand's path, not a jump. */
const REAL_MOVES = 20;
/** A hand rests a moment on its target before it presses, and holds the button briefly. */
const DWELL_MS: [number, number] = [60, 180];
const HOLD_MS: [number, number] = [50, 120];
const between = ([low, high]: [number, number]): number => low + Math.random() * (high - low);
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const READ_TEXT_CHARS = 20_000;
/** A zoomed region is enlarged until it is about this wide, at most four times. */
const ZOOM_WIDTH = 1280;
/** The responses remembered for save_responses, and the most it gives back at once. */
const RESPONSES_KEPT = 300;
const RESPONSES_CAP = 50;
const RESPONSES_BYTES = 8 * 1024 * 1024;
const READABLE_MIME = /json|^text\//i;

type ErrorClass = 'stale_ref' | 'timeout' | 'navigation' | 'js_error' | 'disconnected' | 'bad_args' | 'no_tab' | 'refused';

/** Thrown inside act() and turned into an ActResult at its edge. */
class ActFailure extends Error {
  readonly errorClass: ErrorClass;
  constructor(errorClass: ErrorClass, message: string) {
    super(message);
    this.errorClass = errorClass;
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// ---------- helpers on the Node side ----------

const fingerprint = (url: string, text: string, elements: PageElement[]): string => {
  const hash = url.indexOf('#');
  return createHash('sha1')
    .update(`${hash < 0 ? url : url.slice(0, hash)}\n${text}\n${JSON.stringify(elements)}`)
    .digest('hex')
    .slice(0, 16);
};

/** The host of an address, or null when it has none (about:blank, a data: page). */
const hostIn = (url: string): string | null => {
  try {
    return new URL(url).hostname || null;
  } catch {
    return null;
  }
};

function normalizeUrl(raw: string): string {
  const text = raw.trim();
  if (!text) throw new ActFailure('bad_args', 'navigate needs a url.');
  if (text === 'about:blank') return text;
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    throw new ActFailure('bad_args', `"${text}" is not a web address.`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new ActFailure('bad_args', 'Only http and https addresses can be opened.');
  return url.href;
}

function describeException(details: any): string {
  return String(details?.exception?.description ?? details?.text ?? 'The script threw an error').split('\n')[0]!.slice(0, 300);
}

function toFailure(error: unknown): PageResult & { ok: false } {
  if (error instanceof ActFailure) return { ok: false, errorClass: error.errorClass, message: error.message };
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof CdpError) {
    if (error.kind === 'disconnected') return { ok: false, errorClass: 'disconnected', message: 'The browser is gone.' };
    if (error.kind === 'timeout') return { ok: false, errorClass: 'timeout', message };
    if (/context|navigat|detached|target closed/i.test(message)) return { ok: false, errorClass: 'navigation', message: `The page changed while acting: ${message}` };
  }
  return { ok: false, errorClass: 'js_error', message };
}

/** The width and height a PNG says it has. */
function pngSize(base64: string): { width: number; height: number } {
  const header = Buffer.from(base64.slice(0, 44), 'base64');
  return { width: header.readUInt32BE(16), height: header.readUInt32BE(20) };
}

/** One open tab and what its page is doing, so actions can wait for it to settle. */
/** `inflight` maps each open request to when it started. */
type Tab = { targetId: string; sessionId: string; inflight: Map<string, number>; loading: boolean; loadWaiters: Set<() => void>; mainFrame: string };
/** A response the page received: never its headers or cookies. `done` once its body has fully arrived. */
type Seen = { requestId: string; sessionId: string; url: string; status: number; mime: string; done: boolean };
type TargetInfo = { targetId: string; type: string; url: string; title: string };

/** What a handler hands back: nothing, a line for the agent, or a line with data. */
type Out = string | undefined | { output?: string; data: unknown };

/**
 * A PageSession on the browser at `cdpUrl` (a browser-level DevTools WebSocket). It starts on one page
 * target and can open and switch tabs. If the session cannot be set up, `onClose` still runs, so the
 * caller's cleanup happens on every path.
 */
export async function cdpSession(opts: { cdpUrl: string; liveViewUrl?: string; sessionId?: string; onClose?: () => Promise<void>; pointer?: PointerStyle }): Promise<PageSession> {
  let cdp: CdpClient | undefined;
  try {
    cdp = await connectCdp(opts.cdpUrl);
    return await attach(cdp);
  } catch (error) {
    cdp?.close();
    await opts.onClose?.();
    throw error;
  }

  async function attach(cdp: CdpClient): Promise<PageSession> {
    const tabs = new Map<string, Tab>();
    const responses: Seen[] = [];
    const labels = new Map<string, string>();
    const labelOf = (targetId: string): string => {
      let label = labels.get(targetId);
      if (!label) labels.set(targetId, (label = `t${labels.size + 1}`));
      return label;
    };
    const pageTargets = async (): Promise<TargetInfo[]> =>
      ((await cdp.send('Target.getTargets')).targetInfos as TargetInfo[]).filter((t) => t.type === 'page');

    // Page activity per tab, so actions can wait for the page to settle.
    const onTab = (method: string, listener: (tab: Tab, params: any) => void): void => {
      cdp.on(method, (params, from) => {
        const tab = from ? tabs.get(from) : undefined;
        if (tab) listener(tab, params);
      });
    };
    onTab('Network.requestWillBeSent', (tab, p) => tab.inflight.set(p.requestId, Date.now()));
    onTab('Network.loadingFinished', (tab, p) => {
      tab.inflight.delete(p.requestId);
      const seen = responses.findLast((r) => r.requestId === p.requestId && r.sessionId === tab.sessionId);
      if (seen) seen.done = true;
    });
    onTab('Network.responseReceived', (tab, p) => {
      responses.push({ requestId: p.requestId, sessionId: tab.sessionId, url: String(p.response.url), status: Number(p.response.status), mime: String(p.response.mimeType ?? ''), done: false });
      if (responses.length > RESPONSES_KEPT) responses.shift();
    });
    onTab('Network.loadingFailed', (tab, p) => tab.inflight.delete(p.requestId));
    onTab('Page.frameStartedLoading', (tab, p) => p.frameId === tab.mainFrame && (tab.loading = true));
    onTab('Page.frameStoppedLoading', (tab, p) => p.frameId === tab.mainFrame && (tab.loading = false));
    onTab('Page.frameNavigated', (tab, p) => !p.frame.parentId && tab.inflight.clear());
    onTab('Page.loadEventFired', (tab) => {
      tab.loading = false;
      for (const waiter of [...tab.loadWaiters]) waiter();
    });
    // A dialog would block every later command. Alerts are accepted; confirm and prompt are declined.
    onTab('Page.javascriptDialogOpening', (tab, p) => {
      void cdp.send('Page.handleJavaScriptDialog', { accept: p.type === 'alert' || p.type === 'beforeunload' }, tab.sessionId).catch(() => undefined);
    });
    cdp.on('Target.detachedFromTarget', (p) => void tabs.delete(p.sessionId));

    const attachTab = async (targetId: string): Promise<Tab> => {
      const { sessionId } = await cdp.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
      const tab: Tab = { targetId, sessionId, inflight: new Map(), loading: false, loadWaiters: new Set(), mainFrame: targetId };
      tabs.set(sessionId, tab);
      labelOf(targetId);
      await cdp.send('Page.enable', {}, sessionId);
      await cdp.send('Network.enable', {}, sessionId);
      tab.mainFrame = (await cdp.send('Page.getFrameTree', {}, sessionId)).frameTree.frame.id;
      return tab;
    };

    const first = (await pageTargets())[0];
    let current = await attachTab(first ? first.targetId : (await cdp.send('Target.createTarget', { url: 'about:blank' })).targetId);

    /** When the current action began: settle waits only for the requests started since. */
    let actStarted = 0;
    const send = <T = any>(method: string, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<T> => {
      if (!tabs.has(current.sessionId) && !cdp.isClosed()) return Promise.reject(new ActFailure('no_tab', 'This tab was closed. Use tabs to switch to another.'));
      return cdp.send<T>(method, params, current.sessionId, timeoutMs);
    };

    const nextLoad = (timeoutMs: number): { done: Promise<boolean>; cancel(): void } => {
      const tab = current;
      let finish: (loaded: boolean) => void = () => undefined;
      const done = new Promise<boolean>((resolve) => (finish = resolve));
      const end = (loaded: boolean): void => {
        clearTimeout(timer);
        tab.loadWaiters.delete(onLoad);
        finish(loaded);
      };
      const onLoad = (): void => end(true);
      const timer = setTimeout(() => end(false), timeoutMs);
      tab.loadWaiters.add(onLoad);
      return { done, cancel: () => end(false) };
    };

    /**
     * Wait until no request the action started is in flight for a moment, up to ~2 s, or longer while the
     * main frame is loading. A request already open when the action began (analytics, a long poll) is not
     * the action's doing, and on some sites never ends, so it does not hold the wait.
     */
    const settle = async (): Promise<void> => {
      const tab = current;
      const started = Date.now();
      const since = actStarted;
      await sleep(100);
      let quietSince = Date.now();
      for (;;) {
        const now = Date.now();
        const busy = [...tab.inflight.values()].some((at) => at >= since);
        if (tab.loading || busy) quietSince = now;
        else if (now - quietSince >= 250) return;
        if (now - started >= (tab.loading ? SETTLE_LOADING_MS : SETTLE_MS)) return;
        await sleep(50);
      }
    };

    const evaluate = async (expression: string, opts: { awaitPromise?: boolean; timeoutMs?: number } = {}): Promise<any> => {
      const reply = await send(
        'Runtime.evaluate',
        { expression, returnByValue: true, awaitPromise: opts.awaitPromise ?? false, userGesture: true, ...(opts.timeoutMs ? { timeout: opts.timeoutMs } : {}) },
        opts.timeoutMs ? opts.timeoutMs + 5000 : undefined,
      );
      if (reply.exceptionDetails) throw new ActFailure('js_error', describeException(reply.exceptionDetails));
      return reply.result?.value;
    };

    /** Refs count up across pages and tabs, so a ref never names two elements in one session. */
    let nextRef = 1;
    /** Run one of the inpage.ts functions with the shared library as its first argument. */
    const inPage = async <T>(fn: (lib: PageLib, ...args: any[]) => T, ...args: unknown[]): Promise<T> => {
      const reply = await evaluate(
        `(() => { const lib = (${pageLib})(${nextRef}); const value = (${fn})(${['lib', ...args.map((arg) => JSON.stringify(arg))].join(', ')}); return { value, next: lib.next() }; })()`,
      );
      nextRef = Math.max(nextRef, reply.next);
      return reply.value as T;
    };

    /** What each ref was when the page was last read with it: the role, name and site to find it again by. */
    const known = new Map<string, { role: string; name: string; host: string | null }>();
    const learn = (url: string, found: { ref: string; role: string; name: string }[]): void => {
      for (const { ref, role, name } of found) if (role !== 'text') known.set(ref, { role, name, host: hostIn(url) });
    };

    const lookup = async (ref: string): Promise<string | undefined> => {
      const reply = await send('Runtime.evaluate', { expression: `document.querySelector('[data-browsy-ref="${ref}"]')`, objectGroup: 'browsy' });
      return reply.exceptionDetails ? undefined : reply.result?.objectId;
    };

    /**
     * The element of a ref. A page that renders an element again (or loads again) makes a new element without
     * the ref; then the ref goes to the one control on the same site with the role and name it was read with.
     */
    const resolveRef = async (ref: string): Promise<string> => {
      if (!/^e\d+$/.test(ref)) throw new ActFailure('bad_args', `"${ref}" is not an element ref. Use a ref like e12 from the latest page.`);
      const objectId = await lookup(ref);
      if (objectId) return objectId;
      const was = known.get(ref);
      const matches = was ? await inPage(pageRefind, ref, was.role, was.name, was.host) : 0;
      const again = matches === 1 ? await lookup(ref) : undefined;
      if (again) return again;
      const many = was && matches > 1 ? `, and ${matches} elements on it now are ${was.role} "${was.name}"` : '';
      throw new ActFailure('stale_ref', `Element ${ref} is no longer on the page${many}. Use a ref from the latest page.`);
    };

    const callOn = async <T>(objectId: string, fn: (...args: any[]) => T, args: unknown[] = []): Promise<T> => {
      const reply = await send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: fn.toString(),
        arguments: args.map((value) => ({ value })),
        returnByValue: true,
        awaitPromise: true,
      });
      if (reply.exceptionDetails) throw new ActFailure('js_error', describeException(reply.exceptionDetails));
      return reply.result?.value as T;
    };

    /** Where the mouse last was. A new page keeps the mouse where it is, as a real one would. */
    let mouse: Point = { x: 120, y: 90 };
    const drawPointer = (points: Point[], ms: number, click: boolean, style: PointerStyle): Promise<unknown> =>
      evaluate(`(${pagePointer.toString()})(${JSON.stringify(points)}, ${ms}, ${click}, ${JSON.stringify(style.label)}, ${JSON.stringify(style.color)})`).catch(() => undefined);
    /**
     * Moves the real mouse to `to`. With a pointer style it travels a hand-like path while the drawn pointer
     * follows; `held` keeps the left button down on the way, which is what makes a move a drag; `ring` marks
     * the arrival as a click.
     */
    const moveTo = async (to: Point, held = false, ring = false): Promise<void> => {
      const buttons = held ? { button: 'left', buttons: 1 } : {};
      if (!opts.pointer && !held) {
        await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: to.x, y: to.y });
        mouse = to;
        return;
      }
      const path = pathBetween(mouse, to);
      const ms = opts.pointer ? travelMs(Math.hypot(to.x - mouse.x, to.y - mouse.y)) : 0;
      if (opts.pointer) await drawPointer([mouse, ...path], ms, ring, opts.pointer);
      const started = Date.now();
      // The drawn pointer shows the whole path; the real mouse visits at most a few points of it, since a
      // page with heavy mouse handlers takes ~200 ms over each one. Each is sent on its schedule without
      // waiting for the reply (a round trip on a remote browser); they keep their order, and all are awaited at the end.
      const every = Math.ceil(path.length / REAL_MOVES);
      const real = path.filter((_, index) => (index + 1) % every === 0 || index === path.length - 1);
      const sent: Promise<unknown>[] = [];
      for (const [index, point] of real.entries()) {
        const due = started + (ms * (index + 1)) / real.length;
        if (due > Date.now()) await new Promise((resolve) => setTimeout(resolve, due - Date.now()));
        sent.push(send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y, ...buttons }));
      }
      await Promise.all(sent);
      mouse = to;
    };

    const pressAt = async (at: Point, button: 'left' | 'right' | 'middle' = 'left', count = 1): Promise<void> => {
      await moveTo(at, false, true);
      const held = { left: 1, right: 2, middle: 4 }[button];
      if (opts.pointer) await pause(between(DWELL_MS));
      for (let n = 1; n <= count; n++) {
        await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...at, button, buttons: held, clickCount: n });
        if (opts.pointer) await pause(between(HOLD_MS));
        await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...at, button, buttons: 0, clickCount: n });
      }
    };

    /** Scrolls a ref's element into view and picks the point a hand would click in it. */
    const aimAt = async (objectId: string, ref: string, scroll: 'center' | 'nearest' | 'none' = 'center'): Promise<Point> => {
      const box = await callOn(objectId, pagePoint, [scroll]);
      if (!box || box.w < 1 || box.h < 1) throw new ActFailure('stale_ref', `Element ${ref} is not visible any more.`);
      return opts.pointer ? aimWithin(box) : { x: box.x, y: box.y };
    };

    const press = async (key: KeyPress): Promise<void> => {
      const event = { key: key.key, code: key.code, windowsVirtualKeyCode: key.keyCode, nativeVirtualKeyCode: key.keyCode, modifiers: key.modifiers };
      await send('Input.dispatchKeyEvent', {
        type: key.text ? 'keyDown' : 'rawKeyDown',
        ...event,
        ...(key.text ? { text: key.text } : {}),
        ...(key.commands ? { commands: key.commands } : {}),
      });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
    };
    const pressNamed = async (name: 'Enter' | 'Backspace'): Promise<void> => {
      for (const key of parseKeys(name) as KeyPress[]) await press(key);
    };

    /** Replace what a field holds with `text`, the way a person would: select it, delete it, type. */
    const replaceText = async (objectId: string, what: string, text: string): Promise<void> => {
      const field = await callOn(objectId, pageSelectContents);
      if (!field.editable) throw new ActFailure('bad_args', `${what} is not a text field.`);
      if (field.hadValue) {
        await pressNamed('Backspace');
        await callOn(objectId, pageClearRest);
      }
      if (text) await send('Input.insertText', { text });
    };

    const requirePoint = (x: number, y: number): Point => {
      if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) throw new ActFailure('bad_args', `(${x}, ${y}) is not a point on the page.`);
      return { x, y };
    };

    const listTabs = async (): Promise<{ output: string; data: TabInfo[] }> => {
      const data = (await pageTargets())
        .map((t) => ({ tab: labelOf(t.targetId), url: t.url, title: t.title, current: t.targetId === current.targetId }))
        .sort((a, b) => Number(a.tab.slice(1)) - Number(b.tab.slice(1)));
      return { output: data.map((t) => `${t.tab}${t.current ? ' (current)' : ''} "${t.title}" ${t.url}`).join('\n'), data };
    };
    const switchTo = async (targetId: string): Promise<void> => {
      current = [...tabs.values()].find((tab) => tab.targetId === targetId) ?? (await attachTab(targetId));
      await cdp.send('Target.activateTarget', { targetId }).catch(() => undefined);
    };

    type Handlers = { [K in PageAction['tool']]: (action: Extract<PageAction, { tool: K }>) => Promise<Out> };
    const handlers: Handlers = {
      async navigate({ url }) {
        const target = normalizeUrl(url);
        const load = nextLoad(NAV_TIMEOUT_MS);
        const result = await send('Page.navigate', { url: target });
        if (result.errorText) {
          load.cancel();
          throw new ActFailure('navigation', `Could not open ${target}: ${result.errorText}`);
        }
        if (!result.loaderId) {
          load.cancel();
          return undefined;
        }
        const loaded = await load.done;
        await settle();
        return loaded ? undefined : `Still loading after ${NAV_TIMEOUT_MS / 1000} s; the page may be incomplete.`;
      },
      async history({ direction }) {
        const { currentIndex, entries } = await send<{ currentIndex: number; entries: { id: number }[] }>('Page.getNavigationHistory');
        const entry = entries[currentIndex + (direction === 'back' ? -1 : 1)];
        if (!entry) return direction === 'back' ? 'There is no earlier page.' : 'There is no later page.';
        const load = nextLoad(NAV_TIMEOUT_MS);
        await send('Page.navigateToHistoryEntry', { entryId: entry.id });
        // A page kept whole in memory comes back without a load event; a short wait covers both.
        await Promise.race([load.done, sleep(1500)]);
        load.cancel();
        await settle();
        return undefined;
      },
      async click({ ref }) {
        await pressAt(await aimAt(await resolveRef(ref), ref));
        await settle();
        return undefined;
      },
      async click_at({ x, y, button, count }) {
        await pressAt(requirePoint(x, y), button, Math.min(Math.max(Math.round(count ?? 1), 1), 3));
        await settle();
        return undefined;
      },
      async hover({ x, y }) {
        await moveTo(requirePoint(x, y));
        await settle();
        return undefined;
      },
      async drag({ from, to }) {
        const start = requirePoint(from.x, from.y);
        const end = requirePoint(to.x, to.y);
        await moveTo(start);
        await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...start, button: 'left', buttons: 1, clickCount: 1 });
        await moveTo(end, true);
        await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...end, button: 'left', buttons: 0, clickCount: 1 });
        await settle();
        return undefined;
      },
      async type({ ref, text, submit }) {
        const objectId = await resolveRef(ref);
        const picked = await callOn(objectId, pageSelectOption, [text]);
        if (picked.kind === 'missing') throw new ActFailure('bad_args', `No option "${text}" in ${ref}. Options: ${picked.options.join(' | ')}`);
        let output: string | undefined;
        if (picked.kind === 'selected') {
          output = `Selected "${picked.option}".`;
        } else {
          await pressAt(await aimAt(objectId, ref));
          await replaceText(objectId, `Element ${ref}`, text);
        }
        if (submit) await pressNamed('Enter');
        await settle();
        return output;
      },
      async type_at({ x, y, text, submit }) {
        await pressAt(requirePoint(x, y));
        // The field that took focus, also when it sits inside a web component.
        const focused = await send('Runtime.evaluate', {
          expression: '(() => { let el = document.activeElement; while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement; return el; })()',
          objectGroup: 'browsy',
        });
        if (!focused.result?.objectId) throw new ActFailure('bad_args', `Nothing at (${x}, ${y}) takes text.`);
        await replaceText(focused.result.objectId, `What is at (${x}, ${y})`, text);
        if (submit) await pressNamed('Enter');
        await settle();
        return undefined;
      },
      async insert_text({ text, submit }) {
        if (text) await send('Input.insertText', { text });
        if (submit) await pressNamed('Enter');
        await settle();
        return undefined;
      },
      async key({ keys }) {
        const presses = parseKeys(keys);
        if (typeof presses === 'string') throw new ActFailure('bad_args', presses);
        for (const key of presses) await press(key);
        await settle();
        return undefined;
      },
      async scroll({ direction }) {
        const moved = await evaluate(
          `(() => { const y = scrollY; scrollBy({ top: ${direction === 'up' ? -1 : 1} * Math.round(innerHeight * 0.8), behavior: 'instant' }); return scrollY !== y; })()`,
        );
        await settle();
        return moved ? undefined : `Already at the ${direction === 'up' ? 'top' : 'bottom'} of the page.`;
      },
      async wheel({ x, y, dx, dy }) {
        await send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...requirePoint(x, y), deltaX: dx, deltaY: dy });
        await settle();
        return undefined;
      },
      async wait({ seconds }) {
        if (!Number.isFinite(seconds) || seconds < 0) throw new ActFailure('bad_args', 'wait needs a number of seconds.');
        const tab = current;
        const started = Date.now();
        const end = started + Math.min(seconds, MAX_WAIT_S) * 1000;
        // The page's address, text and size as one signature; unreadable mid-navigation, which counts as a change.
        const look = (): Promise<{ sig: string; queue: boolean }> =>
          evaluate(
            `(() => { const t = document.body ? document.body.innerText : ''; let h = 0; for (let i = 0; i < t.length; i++) h = (h * 31 + t.charCodeAt(i)) | 0; return { sig: location.href + '|' + t.length + '|' + h + '|' + document.getElementsByTagName('*').length, queue: ${QUEUE_TEXT}.test(t) || /queue-it/i.test(location.host) }; })()`,
          ).catch(() => ({ sig: '', queue: false }));
        let { sig, queue } = await look();
        let changed = false;
        let sameSince = Date.now();
        while (Date.now() < end) {
          await sleep(Math.min(WAIT_POLL_MS, end - Date.now()));
          const now = await look();
          queue ||= now.queue;
          if (now.sig !== sig) {
            sig = now.sig;
            changed = true;
            sameSince = Date.now();
          }
          if (queue || !changed) continue;
          // Quiet: the page has stayed the same for a moment and no request started during the wait is still young and open.
          const busy = tab.loading || [...tab.inflight.values()].some((at) => at >= started && Date.now() - at < SETTLE_MS);
          if (!busy && Date.now() - sameSince >= WAIT_QUIET_MS) return `The page changed and settled after ${((Date.now() - started) / 1000).toFixed(1)} s.`;
        }
        if (queue) return 'The page says it is a queue or waiting room, so the whole time was waited.';
        return seconds > MAX_WAIT_S ? `Waited the maximum of ${MAX_WAIT_S} seconds.` : undefined;
      },
      async run_js({ code }) {
        if (!code.trim()) throw new ActFailure('bad_args', 'run_js needs code.');
        let value: unknown;
        try {
          value = await evaluate(code, { awaitPromise: true, timeoutMs: 10_000 });
        } catch (error) {
          // Statements that end in `return` run as the body of an async function.
          if (!(error instanceof ActFailure && /Illegal return/.test(error.message))) throw error;
          value = await evaluate(`(async () => {\n${code}\n})()`, { awaitPromise: true, timeoutMs: 10_000 });
        }
        const json = value === undefined ? 'undefined' : JSON.stringify(value);
        return json.length > JS_RESULT_CAP ? `${json.slice(0, JS_RESULT_CAP)}... (${json.length} characters, cut)` : json;
      },
      async snapshot() {
        return undefined;
      },
      async probe({ target, scroll }) {
        let at: Point | undefined;
        let ref: string | null = null;
        if (target !== 'focus' && 'ref' in target) {
          ref = target.ref;
          at = await aimAt(await resolveRef(ref), ref, scroll);
        } else if (target !== 'focus') {
          at = requirePoint(target.x, target.y);
        }
        const touch = await inPage(pageTouch, ref, at ?? null);
        if (at && (at.x < 0 || at.y < 0 || at.x >= touch.view.w || at.y >= touch.view.h)) {
          throw new ActFailure('bad_args', `${ref ?? `(${at.x}, ${at.y})`} is outside the page view, which is ${touch.view.w} by ${touch.view.h}.`);
        }
        return { data: { ...touch, ...(at ? { at } : {}) } };
      },
      async set_value({ ref, value }) {
        const set = await callOn(await resolveRef(ref), pageSetValue, [value]);
        if (set.kind === 'missing') throw new ActFailure('bad_args', `No option "${value}" in ${ref}. Options: ${set.options.join(' | ')}`);
        if (set.kind === 'refused') throw new ActFailure('bad_args', `The ${set.type} field ${ref} does not take "${value}".`);
        if (set.kind === 'file') throw new ActFailure('bad_args', `Element ${ref} is a file field. Use upload.`);
        if (set.kind === 'not_field') throw new ActFailure('bad_args', `Element ${ref} is not a form field.`);
        await settle();
        return `Now "${set.now}".`;
      },
      async set_files({ ref, files }) {
        const objectId = ref ? await resolveRef(ref) : (await send('Runtime.evaluate', { expression: 'document', objectGroup: 'browsy' })).result.objectId;
        const set = await callOn(objectId, pageSetFiles, [files]);
        if (set.kind === 'unclear') {
          throw new ActFailure('bad_args', ref ? `No file field at or around ${ref}.` : `The page has ${set.count} file fields. Give the ref of the one to use.`);
        }
        if (set.kind === 'single') throw new ActFailure('bad_args', 'That file field takes one file.');
        await settle();
        return `The file field now holds ${set.names.map((name) => `"${name}"`).join(', ')}.${set.accept ? ` It accepts: ${set.accept}.` : ''}`;
      },
      async screenshot({ region }) {
        const view = await evaluate('({ w: innerWidth, h: innerHeight, dpr: devicePixelRatio })');
        const shown: Region = region ?? { x: 0, y: 0, width: view.w, height: view.h };
        if (!(shown.width >= 1 && shown.height >= 1) || shown.x < 0 || shown.y < 0 || shown.x + shown.width > view.w || shown.y + shown.height > view.h) {
          throw new ActFailure('bad_args', `The region must lie inside the page view, which is ${view.w} by ${view.h}.`);
        }
        // A whole view comes out one image pixel per CSS pixel, so a point read off the picture is a point on the page.
        const zoom = region ? Math.min(4, Math.max(1, ZOOM_WIDTH / shown.width)) : 1;
        const { base64 } = await capture(shown, zoom / view.dpr);
        const data: Shot = { mime: 'image/png', base64, ...pngSize(base64), region: shown };
        return { data };
      },
      async find({ query, cap }) {
        if (!query.trim()) throw new ActFailure('bad_args', 'find needs words to look for.');
        const found = await inPage(pageFind, query, Math.min(Math.max(cap ?? FIND_CAP, 1), FIND_MAX));
        learn(String(await evaluate('location.href')), found.found);
        return { data: found };
      },
      async html({ scrollToEnd }) {
        let scrolls = 0;
        if (scrollToEnd) {
          // A list that builds its cards as you scroll (Cleartrip shows 11 of 231 at load) is only whole at the end.
          const height = 'document.documentElement.scrollHeight';
          const from = Number(await evaluate('scrollY'));
          let last = Number(await evaluate(height));
          while (scrolls < HTML_SCROLLS) {
            await evaluate(`scrollTo(0, ${height})`);
            scrolls++;
            await settle();
            // More cards may come a moment after the requests end: watch the height a little before calling it the end.
            let now = Number(await evaluate(height));
            for (const until = Date.now() + HTML_GROW_MS; now <= last && Date.now() < until; ) {
              await sleep(250);
              now = Number(await evaluate(height));
            }
            if (now <= last) break;
            last = now;
          }
          await evaluate(`scrollTo(0, ${from})`);
        }
        return { data: { ...(await inPage(pageHtml)), scrolls } };
      },
      async human_check() {
        return { data: await inPage(humanCheck) };
      },
      async responses({ match }) {
        if (!match.trim()) throw new ActFailure('bad_args', 'save_responses needs part of an address to match, such as "/api/".');
        const page = await evaluate(`({ url: location.href, password: [...document.querySelectorAll('input[type="password" i]')].some((el) => el.value !== '') })`);
        if (page.password) throw new ActFailure('refused', 'This page has a filled password field, so its responses are not saved.');
        const site = hostIn(String(page.url));
        if (!site) throw new ActFailure('bad_args', 'The page is not on a site, so it has no responses of its own.');
        const wanted = responses.filter((r) => r.done && tabs.has(r.sessionId) && r.url.includes(match) && READABLE_MIME.test(r.mime) && onSite(hostIn(r.url), site)).slice(-RESPONSES_CAP);
        const saved: SavedResponse[] = [];
        let total = 0;
        for (const r of wanted) {
          const reply = await cdp.send<{ body: string; base64Encoded: boolean }>('Network.getResponseBody', { requestId: r.requestId }, r.sessionId).catch(() => undefined);
          if (!reply) continue;
          const body = reply.base64Encoded ? Buffer.from(reply.body, 'base64').toString('utf8') : reply.body;
          const bytes = Buffer.byteLength(body);
          if (total + bytes > RESPONSES_BYTES) continue;
          total += bytes;
          saved.push({ url: r.url, status: r.status, mime: r.mime, body, bytes });
        }
        return { data: { responses: saved } };
      },
      async read_text({ offset }) {
        return { data: await inPage(pageText, Math.max(0, Math.round(offset ?? 0)), READ_TEXT_CHARS) };
      },
      async tabs({ op, tab, url }) {
        if (op === 'new') {
          const { targetId } = await cdp.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' });
          await switchTo(targetId);
          const note = url ? await handlers.navigate({ tool: 'navigate', url }) : undefined;
          const list = await listTabs();
          return typeof note === 'string' ? { ...list, output: `${note}\n${list.output}` } : list;
        }
        if (op === 'switch' || op === 'close') {
          const pages = await pageTargets();
          const wanted = pages.find((t) => labelOf(t.targetId) === tab);
          if (!wanted) throw new ActFailure('bad_args', `There is no tab "${tab ?? ''}". Open tabs: ${pages.map((t) => labelOf(t.targetId)).join(', ')}.`);
          if (op === 'switch') {
            await switchTo(wanted.targetId);
          } else {
            const rest = pages.filter((t) => t.targetId !== wanted.targetId);
            const other = rest.find((t) => t.targetId === current.targetId) ?? rest[rest.length - 1];
            if (!other) throw new ActFailure('bad_args', 'That is the only tab; it stays open.');
            await cdp.send('Target.closeTarget', { targetId: wanted.targetId });
            for (const open of tabs.values()) if (open.targetId === wanted.targetId) tabs.delete(open.sessionId);
            await switchTo(other.targetId);
          }
        }
        return listTabs();
      },
    };

    /** A PNG of `region` (CSS pixels of the view), `scale` image pixels per CSS pixel before the screen's own ratio. */
    const capture = async (region: Region, scale: number): Promise<{ base64: string }> => {
      const { cssVisualViewport: visual } = await send<{ cssVisualViewport: { pageX: number; pageY: number } }>('Page.getLayoutMetrics');
      const { data } = await send<{ data: string }>('Page.captureScreenshot', {
        format: 'png',
        clip: { x: region.x + visual.pageX, y: region.y + visual.pageY, width: region.width, height: region.height, scale },
        captureBeyondViewport: false,
      });
      return { base64: data };
    };

    let closing: Promise<void> | undefined;

    const session: PageSession = {
      liveViewUrl: opts.liveViewUrl,
      ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),

      async observe(): Promise<PageRead> {
        for (let attempt = 0; ; attempt++) {
          try {
            const raw = await inPage(pageObserve, TEXT_CAP, ELEMENT_CAP);
            const elements: PageElement[] = raw.elements;
            learn(raw.url, elements);
            const page: Observation = {
              url: raw.url,
              title: raw.title,
              text: raw.text,
              elements,
              fp: fingerprint(raw.url, raw.text, elements),
              tabCount: (await pageTargets()).length,
              scrollY: raw.scrollY,
            };
            return raw.popup ? { ...page, popup: raw.popup } : page;
          } catch (error) {
            // Mid-navigation the page's context can vanish; it comes back in a moment.
            if (attempt >= 3 || cdp.isClosed()) throw error instanceof ActFailure ? new Error(error.message) : error;
            await sleep(300);
          }
        }
      },

      async screencast(onFrame: (frame: ScreenFrame) => void) {
        // The tab the agent is on now; frames are acknowledged so the browser keeps sending them.
        const tab = current;
        const off = cdp.on('Page.screencastFrame', (p, from) => {
          if (from !== tab.sessionId) return;
          void cdp.send('Page.screencastFrameAck', { sessionId: p.sessionId }, tab.sessionId).catch(() => undefined);
          onFrame({ jpeg: String(p.data), width: p.metadata?.deviceWidth ?? null, height: p.metadata?.deviceHeight ?? null, at: Date.now() });
        });
        await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 55, maxWidth: 1280, maxHeight: 800, everyNthFrame: 1 }, tab.sessionId);
        return async () => {
          off();
          await cdp.send('Page.stopScreencast', {}, tab.sessionId).catch(() => undefined);
        };
      },
      async act(action: PageAction): Promise<PageResult<any>> {
        actStarted = Date.now();
        try {
          const run = handlers[action.tool] as (action: PageAction) => Promise<Out>;
          const out = await run(action);
          if (out === undefined) return { ok: true };
          return typeof out === 'string' ? { ok: true, output: out } : { ok: true, ...out };
        } catch (error) {
          return toFailure(error);
        } finally {
          void send('Runtime.releaseObjectGroup', { objectGroup: 'browsy' }).catch(() => undefined);
        }
      },

      close(): Promise<void> {
        closing ??= (async () => {
          cdp.close();
          await opts.onClose?.();
        })();
        return closing;
      },
    };
    return session;
  }
}
