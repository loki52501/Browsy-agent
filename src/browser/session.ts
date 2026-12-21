import { aimWithin, pagePointer, pathBetween, travelMs } from './pointer.ts';
import type { Point, PointerStyle } from './pointer.ts';
import { createHash } from 'node:crypto';
import type { Action, ActResult, BrowserSession, Observation, PageElement } from '../contracts.ts';
import { CdpError, connectCdp } from './cdp.ts';
import type { CdpClient } from './cdp.ts';

const TEXT_CAP = 6000;
const ELEMENT_CAP = 150;
const JS_RESULT_CAP = 4000;
const NAV_TIMEOUT_MS = 15_000;
const SETTLE_MS = 2000;
const SETTLE_LOADING_MS = 10_000;
const MAX_WAIT_S = 30;

type ErrorClass = 'stale_ref' | 'timeout' | 'navigation' | 'js_error' | 'disconnected' | 'bad_args';

/** Thrown inside act() and turned into an ActResult at its edge. */
class ActFailure extends Error {
  readonly errorClass: ErrorClass;
  constructor(errorClass: ErrorClass, message: string) {
    super(message);
    this.errorClass = errorClass;
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// ---------- functions that run inside the page (sent with toString, so they must be self-contained) ----------

function pageObserve(start: number, textCap: number, elementCap: number) {
  const w = window as unknown as { __browsyNext?: number };
  if (typeof w.__browsyNext !== 'number' || w.__browsyNext < start) w.__browsyNext = start;
  const clean = (s: string | null | undefined, cap: number): string => (s ?? '').replace(/\s+/g, ' ').trim().slice(0, cap);
  const BUTTON_TYPES = ['submit', 'button', 'reset', 'image'];
  const selector = [
    'a[href]', 'button', 'input', 'select', 'textarea', 'summary', '[contenteditable=""]', '[contenteditable="true"]',
    ...['button', 'link', 'checkbox', 'radio', 'tab', 'menuitem', 'option', 'switch', 'combobox', 'textbox', 'searchbox'].map((r) => `[role="${r}"]`),
  ].join(',');
  const roleOf = (el: Element): string => {
    const explicit = el.getAttribute('role')?.trim().split(/\s+/)[0];
    if (explicit) return explicit;
    if (el instanceof HTMLAnchorElement) return 'link';
    if (el instanceof HTMLButtonElement || el.tagName === 'SUMMARY') return 'button';
    if (el instanceof HTMLSelectElement) return 'combobox';
    if (el instanceof HTMLInputElement) {
      if (el.type === 'checkbox' || el.type === 'radio') return el.type;
      if (BUTTON_TYPES.includes(el.type)) return 'button';
      if (el.type === 'range') return 'slider';
      if (el.type === 'search') return 'searchbox';
      return 'textbox';
    }
    return 'textbox';
  };
  const nameOf = (el: Element): string => {
    const candidates: (string | null | undefined)[] = [el.getAttribute('aria-label')];
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) candidates.push(labelledBy.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? '').join(' '));
    if (el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement) {
      candidates.push(Array.from(el.labels ?? []).map((label) => label.innerText).join(' '));
      if (el instanceof HTMLInputElement && BUTTON_TYPES.includes(el.type)) candidates.push(el.value);
      candidates.push(el.getAttribute('placeholder'));
    } else {
      candidates.push((el as HTMLElement).innerText);
    }
    candidates.push(el.getAttribute('title'), el.querySelector('img[alt]')?.getAttribute('alt'), el.getAttribute('name'));
    const name = clean(candidates.find((c) => c && c.trim()), 80);
    return (el as HTMLButtonElement).disabled ? `${name} (disabled)` : name;
  };
  const valueOf = (el: Element): string | undefined => {
    if (el instanceof HTMLSelectElement) return clean(el.selectedOptions[0]?.text, 60) || undefined;
    if (el instanceof HTMLTextAreaElement) return clean(el.value, 60) || undefined;
    if (!(el instanceof HTMLInputElement) || BUTTON_TYPES.includes(el.type)) return undefined;
    if (el.type === 'checkbox' || el.type === 'radio') return el.checked ? 'checked' : 'unchecked';
    if (el.type === 'password') return el.value ? '(filled)' : undefined;
    return clean(el.value, 60) || undefined;
  };
  const elements: { ref: string; role: string; name: string; type?: string; value?: string }[] = [];
  // What is on screen comes first, so a menu or panel that just opened is never pushed out by a long page.
  const onScreen: Element[] = [];
  const offScreen: Element[] = [];
  for (const el of Array.from(document.querySelectorAll(selector))) {
    if (el instanceof HTMLInputElement && el.type === 'hidden') continue;
    const rect = el.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1 || !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
    (rect.bottom > 0 && rect.top < window.innerHeight && rect.right > 0 && rect.left < window.innerWidth ? onScreen : offScreen).push(el);
  }
  for (const el of onScreen.concat(offScreen)) {
    if (elements.length >= elementCap) break;
    // One page target: links that would open a new tab open here instead.
    if (el instanceof HTMLAnchorElement && el.target === '_blank') el.removeAttribute('target');
    let ref = el.getAttribute('data-browsy-ref');
    if (!ref) {
      ref = 'e' + w.__browsyNext;
      w.__browsyNext = (w.__browsyNext ?? start) + 1;
      el.setAttribute('data-browsy-ref', ref);
    }
    const entry: (typeof elements)[number] = { ref, role: roleOf(el), name: nameOf(el) };
    if (el instanceof HTMLInputElement) entry.type = el.type;
    const value = valueOf(el);
    if (value !== undefined) entry.value = value;
    elements.push(entry);
  }
  const text = (document.body?.innerText ?? '')
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
  return { url: location.href, title: document.title, text: text.slice(0, textCap), elements, scrollY: Math.round(window.scrollY), next: w.__browsyNext };
}

function pagePoint(this: Element) {
  this.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const rect = this.getBoundingClientRect();
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, w: rect.width, h: rect.height };
}

function pageSelectOption(this: Element, wanted: string) {
  if (!(this instanceof HTMLSelectElement)) return { kind: 'not_select' as const };
  const want = wanted.trim().toLowerCase();
  const options = Array.from(this.options);
  const option =
    options.find((o) => o.text.trim().toLowerCase() === want || o.value.toLowerCase() === want) ??
    options.find((o) => o.text.toLowerCase().includes(want));
  if (!option) return { kind: 'missing' as const, options: options.map((o) => o.text.trim()).slice(0, 30) };
  this.value = option.value;
  this.dispatchEvent(new Event('input', { bubbles: true }));
  this.dispatchEvent(new Event('change', { bubbles: true }));
  return { kind: 'selected' as const, option: option.text.trim() };
}

/** Focus the field and select its contents so the next key replaces them. */
function pageSelectContents(this: Element) {
  const el = this as HTMLElement;
  if (document.activeElement !== el && !el.contains(document.activeElement)) el.focus();
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    try {
      el.select();
    } catch {
      /* some input types have no selection */
    }
    return { editable: true, hadValue: el.value !== '' };
  }
  if (el.isContentEditable) {
    const range = document.createRange();
    range.selectNodeContents(el);
    getSelection()?.removeAllRanges();
    getSelection()?.addRange(range);
    return { editable: true, hadValue: (el.textContent ?? '') !== '' };
  }
  return { editable: false, hadValue: false };
}

/** Whatever the delete key left behind (inputs without selection support), cleared the way a framework notices. */
function pageClearRest(this: Element) {
  const el = this as HTMLElement;
  if ((el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) && el.value !== '') {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, '');
    el.dispatchEvent(new Event('input', { bubbles: true }));
  } else if (el.isContentEditable && el.textContent) {
    el.textContent = '';
  }
  if (document.activeElement !== el) el.focus();
}

// ---------- helpers on the Node side ----------

const KEYS = {
  Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: '\r' },
  Backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 },
} as const;

const fingerprint = (url: string, text: string, elements: PageElement[]): string => {
  const hash = url.indexOf('#');
  return createHash('sha1')
    .update(`${hash < 0 ? url : url.slice(0, hash)}\n${text}\n${JSON.stringify(elements)}`)
    .digest('hex')
    .slice(0, 16);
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

function toFailure(error: unknown): ActResult {
  if (error instanceof ActFailure) return { ok: false, errorClass: error.errorClass, message: error.message };
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof CdpError) {
    if (error.kind === 'disconnected') return { ok: false, errorClass: 'disconnected', message: 'The browser is gone.' };
    if (error.kind === 'timeout') return { ok: false, errorClass: 'timeout', message };
    if (/context|navigat|detached|target closed/i.test(message)) return { ok: false, errorClass: 'navigation', message: `The page changed while acting: ${message}` };
  }
  return { ok: false, errorClass: 'js_error', message };
}

/**
 * A BrowserSession on one page target of the browser at `cdpUrl` (a browser-level DevTools WebSocket).
 * If the session cannot be set up, `onClose` still runs, so the caller's cleanup happens on every path.
 */
export async function cdpSession(opts: { cdpUrl: string; liveViewUrl?: string; onClose?: () => Promise<void>; pointer?: PointerStyle }): Promise<BrowserSession> {
  let cdp: CdpClient | undefined;
  try {
    cdp = await connectCdp(opts.cdpUrl);
    return await attach(cdp);
  } catch (error) {
    cdp?.close();
    await opts.onClose?.();
    throw error;
  }

  async function attach(cdp: CdpClient): Promise<BrowserSession> {
    const { targetInfos } = await cdp.send('Target.getTargets');
    const page = (targetInfos as { targetId: string; type: string }[]).find((t) => t.type === 'page');
    const targetId: string = page ? page.targetId : (await cdp.send('Target.createTarget', { url: 'about:blank' })).targetId;
    const { sessionId } = await cdp.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
    const send = <T = any>(method: string, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<T> =>
      cdp.send<T>(method, params, sessionId, timeoutMs);

    // Page activity, so actions can wait for the page to settle.
    const inflight = new Set<string>();
    let loading = false;
    const loadWaiters = new Set<() => void>();
    const mine = (listener: (params: any) => void) => (params: any, from?: string) => {
      if (from === sessionId) listener(params);
    };
    let mainFrame = targetId;
    cdp.on('Network.requestWillBeSent', mine((p) => inflight.add(p.requestId)));
    cdp.on('Network.loadingFinished', mine((p) => inflight.delete(p.requestId)));
    cdp.on('Network.loadingFailed', mine((p) => inflight.delete(p.requestId)));
    cdp.on('Page.frameStartedLoading', mine((p) => p.frameId === mainFrame && (loading = true)));
    cdp.on('Page.frameStoppedLoading', mine((p) => p.frameId === mainFrame && (loading = false)));
    cdp.on('Page.frameNavigated', mine((p) => !p.frame.parentId && inflight.clear()));
    cdp.on('Page.loadEventFired', mine(() => {
      loading = false;
      for (const waiter of [...loadWaiters]) waiter();
    }));
    // A dialog would block every later command. Alerts are accepted; confirm and prompt are declined.
    cdp.on('Page.javascriptDialogOpening', mine((p) => {
      void send('Page.handleJavaScriptDialog', { accept: p.type === 'alert' || p.type === 'beforeunload' }).catch(() => undefined);
    }));

    await send('Page.enable');
    await send('Network.enable');
    mainFrame = (await send('Page.getFrameTree')).frameTree.frame.id;

    const nextLoad = (timeoutMs: number): { done: Promise<boolean>; cancel(): void } => {
      let finish: (loaded: boolean) => void = () => undefined;
      const done = new Promise<boolean>((resolve) => (finish = resolve));
      const end = (loaded: boolean): void => {
        clearTimeout(timer);
        loadWaiters.delete(onLoad);
        finish(loaded);
      };
      const onLoad = (): void => end(true);
      const timer = setTimeout(() => end(false), timeoutMs);
      loadWaiters.add(onLoad);
      return { done, cancel: () => end(false) };
    };

    /** Wait until no request is in flight for a moment, up to ~2 s, or longer while the main frame is loading. */
    const settle = async (): Promise<void> => {
      const started = Date.now();
      await sleep(100);
      let quietSince = Date.now();
      for (;;) {
        const now = Date.now();
        if (loading || inflight.size > 0) quietSince = now;
        else if (now - quietSince >= 250) return;
        if (now - started >= (loading ? SETTLE_LOADING_MS : SETTLE_MS)) return;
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

    const resolveRef = async (ref: string): Promise<string> => {
      if (!/^e\d+$/.test(ref)) throw new ActFailure('bad_args', `"${ref}" is not an element ref. Use a ref like e12 from the latest page.`);
      const reply = await send('Runtime.evaluate', { expression: `document.querySelector('[data-browsy-ref="${ref}"]')`, objectGroup: 'browsy' });
      if (reply.exceptionDetails || !reply.result?.objectId) {
        throw new ActFailure('stale_ref', `Element ${ref} is no longer on the page. Use a ref from the latest page.`);
      }
      return reply.result.objectId;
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
    /** Moves the real mouse along a hand-like path while the drawn pointer follows the same path. */
    const glideTo = async (to: Point, style: PointerStyle): Promise<void> => {
      const path = pathBetween(mouse, to);
      const ms = travelMs(Math.hypot(to.x - mouse.x, to.y - mouse.y));
      await drawPointer([mouse, ...path], ms, true, style);
      const started = Date.now();
      for (const [index, point] of path.entries()) {
        const due = started + (ms * (index + 1)) / path.length;
        if (due > Date.now()) await new Promise((resolve) => setTimeout(resolve, due - Date.now()));
        await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
      }
      mouse = to;
    };

    const clickAt = async (objectId: string, ref: string): Promise<void> => {
      const box = await callOn(objectId, pagePoint);
      if (!box || box.w < 1 || box.h < 1) throw new ActFailure('stale_ref', `Element ${ref} is not visible any more.`);
      const at = opts.pointer ? aimWithin(box) : { x: box.x, y: box.y };
      if (opts.pointer) await glideTo(at, opts.pointer);
      else await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at });
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...at, button: 'left', buttons: 1, clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...at, button: 'left', buttons: 0, clickCount: 1 });
    };

    const press = async (name: keyof typeof KEYS): Promise<void> => {
      const { text, ...key } = { text: undefined, ...KEYS[name] };
      await send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...key, ...(text ? { text } : {}) });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
    };

    type Handlers = { [K in Action['tool']]: (action: Extract<Action, { tool: K }>) => Promise<string | undefined> };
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
      async click({ ref }) {
        await clickAt(await resolveRef(ref), ref);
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
          await clickAt(objectId, ref);
          const field = await callOn(objectId, pageSelectContents);
          if (!field.editable) throw new ActFailure('bad_args', `Element ${ref} is not a text field.`);
          if (field.hadValue) {
            await press('Backspace');
            await callOn(objectId, pageClearRest);
          }
          if (text) await send('Input.insertText', { text });
        }
        if (submit) await press('Enter');
        await settle();
        return output;
      },
      async scroll({ direction }) {
        const moved = await evaluate(
          `(() => { const y = scrollY; scrollBy({ top: ${direction === 'up' ? -1 : 1} * Math.round(innerHeight * 0.8), behavior: 'instant' }); return scrollY !== y; })()`,
        );
        await settle();
        return moved ? undefined : `Already at the ${direction === 'up' ? 'top' : 'bottom'} of the page.`;
      },
      async wait({ seconds }) {
        if (!Number.isFinite(seconds) || seconds < 0) throw new ActFailure('bad_args', 'wait needs a number of seconds.');
        await sleep(Math.min(seconds, MAX_WAIT_S) * 1000);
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
    };

    let nextRef = 1;
    let closing: Promise<void> | undefined;

    return {
      liveViewUrl: opts.liveViewUrl,

      async observe(): Promise<Observation> {
        for (let attempt = 0; ; attempt++) {
          try {
            const raw = await evaluate(`(${pageObserve})(${nextRef}, ${TEXT_CAP}, ${ELEMENT_CAP})`);
            nextRef = raw.next;
            const { targetInfos } = await cdp.send('Target.getTargets');
            const elements: PageElement[] = raw.elements;
            return {
              url: raw.url,
              title: raw.title,
              text: raw.text,
              elements,
              fp: fingerprint(raw.url, raw.text, elements),
              tabCount: (targetInfos as { type: string }[]).filter((t) => t.type === 'page').length,
              scrollY: raw.scrollY,
            };
          } catch (error) {
            // Mid-navigation the page's context can vanish; it comes back in a moment.
            if (attempt >= 3 || cdp.isClosed()) throw error instanceof ActFailure ? new Error(error.message) : error;
            await sleep(300);
          }
        }
      },

      async act(action: Action): Promise<ActResult> {
        try {
          const run = handlers[action.tool] as (action: Action) => Promise<string | undefined>;
          const output = await run(action);
          return output === undefined ? { ok: true } : { ok: true, output };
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
  }
}
