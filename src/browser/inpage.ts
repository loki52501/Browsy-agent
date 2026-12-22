// Functions that run inside the page. Each is sent as source text (toString), so each must be
// self-contained: what they share lives in pageLib, which is evaluated first and handed in as `lib`.

export type FieldFacts = { type: string; autocomplete: string; hints: string };

/** What one element is, as far as the stops and the click report need to know. */
export type ElementFacts = { ref?: string; tag: string; role: string; name: string; field?: FieldFacts; frame?: string };

/** A layer floating over the page. `whole` is false when it leaves part of the page reachable. */
export type Popup = { text: string; whole: boolean; close?: { ref: string; name: string } };

/** What an action would reach, read from the page before anything is done. */
export type Touch = {
  url: string;
  view: { w: number; h: number };
  /** Where the pointer would land; absent when the target is whatever has focus. */
  at?: { x: number; y: number };
  /** The element meant: the ref's element, the control at the point, or the focused element. */
  target?: ElementFacts;
  /** What lies on top of a ref's element at the point: the click would land on this instead. */
  cover?: ElementFacts;
  /** The button Enter would press from the target: its form's submit button. */
  submit?: ElementFacts;
  /** Every visible field, frame and button name on the page: what tells a payment page from any other. */
  fields: FieldFacts[];
  frames: string[];
  controls: string[];
};

export type Found = { ref: string; role: string; name: string; x: number; y: number; onScreen: boolean };

export type PageLib = ReturnType<typeof pageLib>;

export function pageLib(start: number) {
  const w = window as unknown as { __browsyNext?: number };
  if (typeof w.__browsyNext !== 'number' || w.__browsyNext < start) w.__browsyNext = start;
  const clean = (s: string | null | undefined, cap: number): string => (s ?? '').replace(/\s+/g, ' ').trim().slice(0, cap);
  const BUTTON_TYPES = ['submit', 'button', 'reset', 'image'];
  const SELECTOR = [
    'a[href]', 'button', 'input', 'select', 'textarea', 'summary', '[contenteditable=""]', '[contenteditable="true"]',
    ...['button', 'link', 'checkbox', 'radio', 'tab', 'menuitem', 'option', 'switch', 'combobox', 'textbox', 'searchbox'].map((r) => `[role="${r}"]`),
  ].join(',');
  const DIALOG = 'dialog[open],[role="dialog"],[role="alertdialog"],[aria-modal="true"]';
  const ICONS =
    'close dismiss cancel cross remove delete trash search menu hamburger cart basket bag back previous prev next forward plus add minus edit pencil share user account profile heart favorite favourite wishlist star filter sort settings gear info help play pause download upload calendar location home bell more expand collapse swap refresh copy mail phone chat send mic camera eye print save check tick arrow chevron caret up down left right'.split(
      ' ',
    );

  const visible = (el: Element): boolean => {
    const rect = el.getBoundingClientRect();
    return rect.width >= 1 && rect.height >= 1 && el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  };
  const onScreen = (el: Element): boolean => {
    const rect = el.getBoundingClientRect();
    return rect.bottom > 0 && rect.top < window.innerHeight && rect.right > 0 && rect.left < window.innerWidth;
  };

  // Some sites give the whole body a hand cursor; there it says nothing about what is clickable.
  const handEverywhere = !!document.body && getComputedStyle(document.body).cursor === 'pointer';
  const hand = (el: Element | null): boolean =>
    !handEverywhere && !!el && el !== document.body && el !== document.documentElement && getComputedStyle(el).cursor === 'pointer';
  /** The outermost element around `el` that shows a hand cursor: a clickable block the markup does not call a button. */
  const handBlock = (el: Element): Element | null => {
    if (!hand(el)) return null;
    let top = el;
    while (hand(top.parentElement)) top = top.parentElement as Element;
    return top;
  };
  /** The button, link, field or hand-cursor block an element belongs to. */
  const controlOf = (el: Element): Element | null => el.closest(SELECTOR) ?? handBlock(el);

  const isField = (el: Element): boolean =>
    (el instanceof HTMLInputElement && !BUTTON_TYPES.includes(el.type)) || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement;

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
    if (el instanceof HTMLTextAreaElement || (el as HTMLElement).isContentEditable) return 'textbox';
    return 'button';
  };

  /** What an icon is, read from the words the markup uses for it: "close", "arrow left". */
  const iconHint = (el: Element): string => {
    const svg = el.matches('svg') ? el : el.querySelector('svg');
    const use = el.querySelector('use');
    const raw = [
      el.getAttribute('data-testid'), el.getAttribute('data-icon'), el.id, el.getAttribute('class'),
      svg?.getAttribute('class'), svg?.getAttribute('data-icon'), svg?.id,
      use?.getAttribute('href') ?? use?.getAttribute('xlink:href'),
      el.querySelector('img')?.getAttribute('src')?.split(/[/?#]/).filter(Boolean).pop(),
      el.querySelector('i')?.getAttribute('class'),
    ].filter(Boolean).join(' ');
    const found: string[] = [];
    for (const token of raw.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z]+/)) {
      if (ICONS.includes(token) && !found.includes(token)) found.push(token);
    }
    return found.slice(0, 2).join(' ');
  };
  const nearText = (el: Element): string => {
    let node = el.parentElement;
    for (let depth = 0; node && node !== document.body && depth < 3; depth++, node = node.parentElement) {
      const text = clean(node.innerText, 40);
      if (text) return text;
    }
    return '';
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
    candidates.push(
      el.getAttribute('title'), el.querySelector('img[alt]')?.getAttribute('alt'),
      el.querySelector('svg title')?.textContent, el.querySelector('svg[aria-label]')?.getAttribute('aria-label'),
      el.getAttribute('name'),
    );
    let name = clean(candidates.find((c) => c && c.trim()), 80);
    // An icon-only control: say what the icon is if the markup hints at it, else what it sits next to.
    // A large block with no words (a backdrop) is not an icon and stays unnamed.
    const rect = el.getBoundingClientRect();
    const iconSized = (rect.width <= 64 && rect.height <= 64) || !!el.querySelector('svg,img,i,use') || el.matches('svg,img');
    if (!name && !isField(el) && iconSized) {
      const hint = iconHint(el);
      const near = hint ? '' : nearText(el);
      name = hint ? `${hint} (icon)` : near ? `icon near "${near}"` : '';
    }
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

  const refOf = (el: Element): string => {
    let ref = el.getAttribute('data-browsy-ref');
    if (!ref) {
      ref = 'e' + w.__browsyNext;
      w.__browsyNext = (w.__browsyNext ?? start) + 1;
      el.setAttribute('data-browsy-ref', ref);
    }
    return ref;
  };

  /** Every visible control of the document: buttons, links and fields, then clickable blocks that are none of those. */
  const controls = (): Element[] => {
    const found: Element[] = [];
    for (const el of Array.from(document.querySelectorAll(SELECTOR))) {
      if (el instanceof HTMLInputElement && el.type === 'hidden') continue;
      if (visible(el)) found.push(el);
    }
    const tooBig = window.innerWidth * window.innerHeight * 0.3;
    for (const el of Array.from(document.body?.querySelectorAll('*') ?? [])) {
      if (!hand(el) || hand(el.parentElement) || el.closest(SELECTOR) || Array.from(el.querySelectorAll(SELECTOR)).some(visible)) continue;
      // A label beside its field is that field's name, not one more button.
      if (el instanceof HTMLLabelElement && el.control && visible(el.control)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width * rect.height <= tooBig && visible(el)) found.push(el);
    }
    return found;
  };

  /** A layer that floats over the middle of the page, with the control that looks like its way out. */
  const popup = (): { text: string; whole: boolean; close?: { ref: string; name: string } } | undefined => {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const floats = (node: Element): boolean => {
      if (node.matches(DIALOG)) return true;
      // Whatever is hit at the point is already on top, so a fixed layer needs no z-index to count.
      // An absolute one does: pages are full of absolute blocks that are part of the layout.
      const style = getComputedStyle(node);
      if (style.position !== 'fixed' && !(style.position === 'absolute' && parseInt(style.zIndex, 10) >= 10)) return false;
      const rect = node.getBoundingClientRect();
      return rect.width >= vw * 0.25 && rect.height >= vh * 0.25;
    };
    // The outermost floating ancestor is the pop-up together with its backdrop; the innermost is its box.
    const layersAt = (x: number, y: number): Element[] => {
      const layers: Element[] = [];
      for (let node = document.elementFromPoint(x, y); node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
        if (floats(node)) layers.push(node);
      }
      return layers;
    };
    const middle = layersAt(vw / 2, vh / 2);
    const around = [[0.5, 0.25], [0.5, 0.75], [0.25, 0.5], [0.75, 0.5]].map(([fx, fy]) => layersAt(vw * (fx ?? 0), vh * (fy ?? 0)).pop());
    let layer = middle[middle.length - 1];
    if (!layer) {
      const twice = around.find((candidate, i) => candidate && around.indexOf(candidate) !== i);
      if (!twice) return undefined;
      layer = twice;
    }
    // A layer that holds nearly all the page's words is the page itself, laid out as a fixed shell.
    const words = (el: Element | null): number => clean((el as HTMLElement | null)?.innerText, 100_000).length;
    if (words(layer) >= words(document.body) * 0.9) return undefined;
    const whole = around.every((candidate) => candidate === layer);
    const box = middle.find((candidate) => clean((candidate as HTMLElement).innerText, 1)) ?? layer;
    const boxRect = box.getBoundingClientRect();
    const inside = controls().filter((el) => layer.contains(el));
    const EXIT = /^(close|dismiss|cancel|cross|no,? thanks|not now|skip|maybe later|later|got it)\b|^[x×✕✖]$/i;
    const cornerDistance = (el: Element): number => {
      const rect = el.getBoundingClientRect();
      return Math.hypot(boxRect.right - (rect.left + rect.width / 2), boxRect.top - (rect.top + rect.height / 2));
    };
    const small = inside.filter((el) => {
      const rect = el.getBoundingClientRect();
      return rect.width <= 60 && rect.height <= 60 && !isField(el);
    });
    const close = inside.find((el) => EXIT.test(nameOf(el))) ?? small.sort((a, b) => cornerDistance(a) - cornerDistance(b))[0];
    return {
      text: clean((box as HTMLElement).innerText, 160),
      whole,
      ...(close ? { close: { ref: refOf(close), name: `${roleOf(close)} "${nameOf(close)}"` } } : {}),
    };
  };

  return { clean, BUTTON_TYPES, SELECTOR, visible, onScreen, controlOf, isField, roleOf, nameOf, valueOf, refOf, controls, popup, next: () => w.__browsyNext ?? start };
}

/** The page as the agent reads it: its controls with refs, its text, and a pop-up if one floats over it. */
export function pageObserve(lib: PageLib, textCap: number, elementCap: number) {
  const elements: { ref: string; role: string; name: string; type?: string; value?: string }[] = [];
  // What is on screen comes first, so a menu or panel that just opened is never pushed out by a long page.
  const onScreen: Element[] = [];
  const offScreen: Element[] = [];
  for (const el of lib.controls()) (lib.onScreen(el) ? onScreen : offScreen).push(el);
  for (const el of onScreen.concat(offScreen)) {
    if (elements.length >= elementCap) break;
    // One page target: links that would open a new tab open here instead.
    if (el instanceof HTMLAnchorElement && el.target === '_blank') el.removeAttribute('target');
    const entry: (typeof elements)[number] = { ref: lib.refOf(el), role: lib.roleOf(el), name: lib.nameOf(el) };
    if (el instanceof HTMLInputElement) entry.type = el.type;
    const value = lib.valueOf(el);
    if (value !== undefined) entry.value = value;
    elements.push(entry);
  }
  const text = (document.body?.innerText ?? '')
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
  return { url: location.href, title: document.title, text: text.slice(0, textCap), elements, scrollY: Math.round(window.scrollY), popup: lib.popup() };
}

/** Facts about what is at a ref, at a point, or (with neither) in focus. Reads only. */
export function pageTouch(lib: PageLib, ref: string | null, at: { x: number; y: number } | null) {
  type Facts = { ref?: string; tag: string; role: string; name: string; field?: { type: string; autocomplete: string; hints: string }; frame?: string };
  const hintsOf = (el: Element): string => {
    const labels = Array.from((el as HTMLInputElement).labels ?? []).map((label) => label.innerText);
    return lib.clean([el.getAttribute('name'), el.id, el.getAttribute('placeholder'), el.getAttribute('aria-label'), el.getAttribute('data-testid'), ...labels].filter(Boolean).join(' '), 200);
  };
  const frameFacts = (frame: Element): string => lib.clean([frame.getAttribute('src'), frame.getAttribute('name'), frame.getAttribute('title'), frame.id].filter(Boolean).join(' '), 300);
  // Read by tag, not by class: an element of a frame's own document is not an instance of this window's classes.
  const fieldOf = (el: Element) => {
    const tag = el.tagName;
    const type = tag === 'INPUT' ? (el as HTMLInputElement).type || 'text' : tag === 'SELECT' ? 'select' : 'text';
    const isField = tag === 'TEXTAREA' || tag === 'SELECT' || (tag === 'INPUT' && !lib.BUTTON_TYPES.includes(type)) || (el as HTMLElement).isContentEditable;
    return isField ? { type, autocomplete: (el.getAttribute('autocomplete') ?? '').toLowerCase(), hints: hintsOf(el) } : undefined;
  };
  const framedFacts = (el: Element): Facts => {
    const control = el.closest('button,a[href],input,select,textarea,[role="button"],[contenteditable=""],[contenteditable="true"]') ?? el;
    const tag = control.tagName.toLowerCase();
    const field = fieldOf(control);
    if (field) return { tag, role: 'textbox', name: lib.clean(control.getAttribute('aria-label') || control.getAttribute('placeholder') || control.getAttribute('name'), 80), field };
    const pressable = tag === 'button' || tag === 'input' || tag === 'a' || control.getAttribute('role') === 'button';
    return {
      tag,
      role: !pressable ? '' : tag === 'a' ? 'link' : 'button',
      name: lib.clean(control.getAttribute('aria-label') || (control as HTMLElement).innerText || (control as HTMLInputElement).value || control.getAttribute('title'), 80),
    };
  };
  const facts = (el: Element | null | undefined): Facts | undefined => {
    if (!el) return undefined;
    if (el.ownerDocument !== document) return framedFacts(el);
    const known = lib.controlOf(el) === el;
    const out: Facts = {
      tag: el.tagName.toLowerCase(),
      role: known ? lib.roleOf(el) : '',
      // For something that is not a control, its own words only: a container's text says nothing about the point.
      name: known ? lib.nameOf(el) : lib.clean(Array.from(el.childNodes).filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent).join(' '), 60),
    };
    if (known) out.ref = lib.refOf(el);
    const field = fieldOf(el);
    if (field) out.field = field;
    if (el.tagName === 'IFRAME') out.frame = frameFacts(el);
    return out;
  };
  /**
   * What is really there: inside an open shadow root, or a frame of the same site, the element within.
   * A frame of another site cannot be read, so the walk stops on the frame itself.
   */
  const pierce = (el: Element | null, point: { x: number; y: number } | null): Element | null => {
    for (let depth = 0; el && depth < 8; depth++) {
      let inner: Element | null = null;
      if (el.shadowRoot) {
        inner = point ? el.shadowRoot.elementFromPoint(point.x, point.y) : el.shadowRoot.activeElement;
      } else if (el.tagName === 'IFRAME') {
        let inside: Document | null = null;
        try {
          inside = (el as HTMLIFrameElement).contentDocument;
        } catch {
          /* another site's frame */
        }
        if (!inside) break;
        if (point) {
          const rect = el.getBoundingClientRect();
          point = { x: point.x - rect.left - el.clientLeft, y: point.y - rect.top - el.clientTop };
        }
        inner = point ? inside.elementFromPoint(point.x, point.y) : inside.activeElement !== inside.body ? inside.activeElement : null;
      }
      if (!inner || inner === el) break;
      el = inner;
    }
    return el;
  };
  const whole = (el: Element | null): Element | null => (el && el.ownerDocument === document ? (lib.controlOf(el) ?? el) : el);

  const meant = ref ? document.querySelector(`[data-browsy-ref="${ref}"]`) : null;
  const top = at ? document.elementFromPoint(at.x, at.y) : null;
  let target: Element | null;
  let cover: Element | null = null;
  if (ref) {
    target = meant;
    const control = meant ? lib.controlOf(meant) : null;
    const same =
      !top || !meant || meant.contains(top) || (control !== null && control === lib.controlOf(top)) ||
      (top.closest('label') as HTMLLabelElement | null)?.control === meant ||
      (meant instanceof HTMLLabelElement && meant.control === top);
    if (!same) cover = whole(pierce(top, at));
  } else if (at) {
    target = whole(pierce(top, at));
  } else {
    target = pierce(document.activeElement && document.activeElement !== document.body ? document.activeElement : null, null);
  }
  // Enter in a field presses its form's submit button.
  const single = target && /^(INPUT|SELECT)$/.test(target.tagName) && !lib.BUTTON_TYPES.includes((target as HTMLInputElement).type);
  const submit = single ? (target as HTMLInputElement).form?.querySelector('button:not([type]),button[type="submit"],input[type="submit"],input[type="image"]') : null;

  // Every visible field, also inside open shadow roots and frames of the same site.
  const fields: { type: string; autocomplete: string; hints: string }[] = [];
  const collect = (root: Document | ShadowRoot, depth: number): void => {
    for (const el of Array.from(root.querySelectorAll('*'))) {
      const field = (el as HTMLInputElement).type === 'hidden' ? undefined : fieldOf(el);
      if (field && lib.visible(el)) fields.push(field);
      if (depth >= 4) continue;
      if (el.shadowRoot) collect(el.shadowRoot, depth + 1);
      if (el.tagName !== 'IFRAME') continue;
      try {
        const inside = (el as HTMLIFrameElement).contentDocument;
        if (inside) collect(inside, depth + 1);
      } catch {
        /* another site's frame */
      }
    }
  };
  collect(document, 0);
  const frames = Array.from(document.querySelectorAll('iframe')).filter(lib.visible).map((frame) => frameFacts(frame));
  const controls = Array.from(document.querySelectorAll(lib.SELECTOR))
    .filter((el) => !lib.isField(el) && lib.visible(el))
    .map((el) => lib.nameOf(el))
    .filter(Boolean);
  return {
    url: location.href,
    view: { w: window.innerWidth, h: window.innerHeight },
    target: facts(target),
    cover: facts(cover),
    submit: facts(submit),
    fields,
    frames,
    controls,
  };
}

/**
 * Gives `ref` to the one visible control on `host` with this role and name: the element the ref was on is
 * gone, most often because the page rendered it again as a new element. Returns how many controls match,
 * or -1 when the page is on another site.
 */
export function pageRefind(lib: PageLib, ref: string, role: string, name: string, host: string | null) {
  if (location.hostname !== host) return -1;
  const matches = lib.controls().filter((el) => lib.roleOf(el) === role && lib.nameOf(el) === name);
  if (matches.length === 1) matches[0]!.setAttribute('data-browsy-ref', ref);
  return matches.length;
}

/** Controls and pieces of text that hold every word of `query`, best first. Each gets a ref. */
export function pageFind(lib: PageLib, query: string, cap: number) {
  const phrase = query.toLowerCase().replace(/\s+/g, ' ').trim();
  const words = phrase.split(' ').filter(Boolean);
  const holds = (text: string): boolean => words.every((word) => text.includes(word));
  const matches: { el: Element; role: string; name: string; rank: number }[] = [];
  const taken = new Set<Element>();
  for (const el of lib.controls()) {
    const role = lib.roleOf(el);
    const name = lib.nameOf(el);
    const all = `${role} ${name} ${lib.valueOf(el) ?? ''} ${el instanceof HTMLInputElement ? el.type : ''}`.toLowerCase();
    if (!holds(all)) continue;
    const lower = name.toLowerCase();
    matches.push({ el, role, name, rank: lower === phrase ? 0 : lower.includes(phrase) ? 1 : 2 });
    taken.add(el);
  }
  // Then plain text: the smallest element whose own text holds the words.
  const walker = document.createTreeWalker(document.body ?? document.documentElement, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const el = node.parentElement;
    if (!el || taken.has(el) || el.closest('script,style,noscript')) continue;
    const own = Array.from(el.childNodes).filter((child) => child.nodeType === Node.TEXT_NODE).map((child) => child.textContent ?? '').join(' ');
    if (!holds(own.toLowerCase().replace(/\s+/g, ' ')) || !lib.visible(el)) continue;
    taken.add(el);
    const control = lib.controlOf(el);
    if (control && taken.has(control)) continue;
    matches.push({ el, role: 'text', name: lib.clean(el.innerText, 80), rank: 3 });
  }
  const ranked = matches
    .map((match, index) => ({ ...match, index, on: lib.onScreen(match.el) }))
    .sort((a, b) => a.rank - b.rank || Number(b.on) - Number(a.on) || a.index - b.index);
  return {
    total: ranked.length,
    found: ranked.slice(0, cap).map((match) => {
      const rect = match.el.getBoundingClientRect();
      return { ref: lib.refOf(match.el), role: match.role, name: match.name, x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2), onScreen: match.on };
    }),
  };
}

/** The page's words without its controls: the article or main part when it holds most of them. */
export function pageText(_lib: PageLib, offset: number, cap: number) {
  const body = document.body?.innerText ?? '';
  const main = document.querySelector<HTMLElement>('article, main, [role="main"]')?.innerText ?? '';
  const text = (main.length > body.length * 0.5 ? main : body)
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
  return { url: location.href, title: document.title, text: text.slice(offset, offset + cap), offset, total: text.length };
}

export function pagePoint(this: Element, scroll: 'center' | 'nearest' | 'none' = 'center') {
  if (scroll !== 'none') this.scrollIntoView({ block: scroll, inline: scroll, behavior: 'instant' });
  const rect = this.getBoundingClientRect();
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, w: rect.width, h: rect.height };
}

export function pageSelectOption(this: Element, wanted: string) {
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
export function pageSelectContents(this: Element) {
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
  // A frame holds its own focused field; keys typed now go to it.
  return { editable: el instanceof HTMLIFrameElement, hadValue: false };
}

/** Whatever the delete key left behind (inputs without selection support), cleared the way a framework notices. */
export function pageClearRest(this: Element) {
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

/** Set a field without typing: a value for text-like inputs, an option for a select, on or off for a checkbox or radio. */
export function pageSetValue(this: Element, value: string | boolean) {
  const el = this as HTMLElement;
  const fire = (): void => {
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  if (el instanceof HTMLSelectElement) {
    const want = String(value).trim().toLowerCase();
    const options = Array.from(el.options);
    const option = options.find((o) => o.text.trim().toLowerCase() === want || o.value.toLowerCase() === want) ?? options.find((o) => o.text.toLowerCase().includes(want));
    if (!option) return { kind: 'missing' as const, options: options.map((o) => o.text.trim()).slice(0, 30) };
    el.value = option.value;
    fire();
    return { kind: 'set' as const, now: option.text.trim() };
  }
  if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) {
    const want = value === true || /^(true|on|yes|checked|1)$/i.test(String(value));
    if (el.checked !== want) el.click();
    return { kind: 'set' as const, now: el.checked ? 'checked' : 'unchecked' };
  }
  if (el instanceof HTMLInputElement && el.type === 'file') return { kind: 'file' as const };
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, String(value));
    fire();
    // A date or number input drops a value it cannot hold.
    return el.value === '' && String(value) !== '' ? { kind: 'refused' as const, type: el.type } : { kind: 'set' as const, now: el.type === 'password' ? '(filled)' : el.value };
  }
  if (el.isContentEditable) {
    el.textContent = String(value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return { kind: 'set' as const, now: String(value) };
  }
  return { kind: 'not_field' as const };
}

/**
 * Put files into a file input, as if the person had picked them. `this` is the input, something that
 * holds or sits beside it (its button or label), or the document when the page has one file input.
 */
export function pageSetFiles(this: Element | Document, files: { name: string; mime: string; base64: string }[]) {
  const isFileInput = (el: Element | null | undefined): el is HTMLInputElement => el instanceof HTMLInputElement && el.type === 'file';
  let input: HTMLInputElement | undefined;
  if (this instanceof Document) {
    const all = Array.from(this.querySelectorAll('input[type="file"]')).filter(isFileInput);
    if (all.length !== 1) return { kind: 'unclear' as const, count: all.length };
    input = all[0];
  } else if (isFileInput(this)) {
    input = this;
  } else {
    const viaLabel = (this.closest('label') as HTMLLabelElement | null)?.control;
    if (isFileInput(viaLabel)) input = viaLabel;
    for (let node: Element | null = this, depth = 0; !input && node && depth < 5; depth++, node = node.parentElement) {
      const inner = node.querySelector('input[type="file"]');
      if (isFileInput(inner)) input = inner;
    }
  }
  if (!input) return { kind: 'unclear' as const, count: 0 };
  if (files.length > 1 && !input.multiple) return { kind: 'single' as const };
  const transfer = new DataTransfer();
  for (const file of files) {
    const bytes = Uint8Array.from(atob(file.base64), (c) => c.charCodeAt(0));
    transfer.items.add(new File([bytes], file.name, { type: file.mime }));
  }
  input.files = transfer.files;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
  return { kind: 'set' as const, names: Array.from(input.files ?? []).map((f) => f.name), accept: input.accept };
}

/**
 * The page as it stands now, as HTML: the live document, with each field's current value written
 * in, every password field blank, and scripts left out. Each control carries its ref in
 * data-browsy-ref. What leaves the browser is only this text.
 */
export function pageHtml(lib: PageLib) {
  // Every button, link and field gets its ref first, so a script reading the saved page can hand back a ref to click.
  for (const el of lib.controls()) lib.refOf(el);
  const fields = 'input, textarea, select';
  const live = Array.from(document.querySelectorAll(fields));
  const copy = document.documentElement.cloneNode(true) as HTMLElement;
  const copied = Array.from(copy.querySelectorAll(fields));
  live.forEach((el, index) => {
    const out = copied[index];
    if (!out) return;
    if (el instanceof HTMLInputElement) {
      if (el.type === 'password') return void out.setAttribute('value', '');
      if (el.type === 'checkbox' || el.type === 'radio') return void (el.checked ? out.setAttribute('checked', '') : out.removeAttribute('checked'));
      if (el.type !== 'file') out.setAttribute('value', el.value);
    } else if (el instanceof HTMLTextAreaElement) {
      out.textContent = el.value;
    } else if (el instanceof HTMLSelectElement) {
      Array.from(out.querySelectorAll('option')).forEach((option, at) => (el.options[at]?.selected ? option.setAttribute('selected', '') : option.removeAttribute('selected')));
    }
  });
  // A password the page wrote into an attribute, in any form: blank too.
  copy.querySelectorAll('input[type="password" i]').forEach((el) => el.setAttribute('value', ''));
  copy.querySelectorAll('script').forEach((el) => el.remove());
  return { html: `<!doctype html>\n${copy.outerHTML}`, url: location.href, title: document.title };
}

/** A human check on the page, read from the page itself: what kind, and whether it is already passed. */
export type HumanCheck = {
  /** interstitial: a whole-page "Just a moment" check that clears by itself; the others are widgets to solve. */
  kind: 'none' | 'interstitial' | 'cloudflare' | 'recaptcha' | 'hcaptcha' | 'press&hold' | 'text';
  /** The widget's response field is filled: the check is done and the form may be sent. */
  solved: boolean;
  evidence: string;
};

export function humanCheck(_lib: PageLib): HumanCheck {
  const text = (document.body?.innerText ?? '').slice(0, 8000).toLowerCase();
  const title = document.title.toLowerCase();
  const frames = Array.from(document.querySelectorAll('iframe')).map((frame) => frame.getAttribute('src') ?? '');
  const field = (selector: string): string | null => {
    const el = document.querySelector(selector) as HTMLInputElement | HTMLTextAreaElement | null;
    return el ? el.value : null;
  };
  if (/^just a moment/.test(title) || /verifying you are human|checking your browser|checking if the site connection is secure/.test(text)) {
    return { kind: 'interstitial', solved: false, evidence: `whole-page check: "${document.title}"` };
  }
  const turnstile = field('input[name="cf-turnstile-response"]');
  if (turnstile !== null || frames.some((src) => /challenges\.cloudflare\.com/.test(src)) || document.querySelector('.cf-turnstile')) {
    return { kind: 'cloudflare', solved: Boolean(turnstile), evidence: 'Cloudflare Turnstile widget' };
  }
  const recaptcha = field('#g-recaptcha-response, textarea[name="g-recaptcha-response"]');
  if (recaptcha !== null || frames.some((src) => /google\.com\/recaptcha|recaptcha\.net/.test(src)) || document.querySelector('.g-recaptcha')) {
    return { kind: 'recaptcha', solved: Boolean(recaptcha), evidence: 'reCAPTCHA widget' };
  }
  const hcaptcha = field('textarea[name="h-captcha-response"]');
  if (hcaptcha !== null || frames.some((src) => /hcaptcha\.com/.test(src)) || document.querySelector('.h-captcha')) {
    return { kind: 'hcaptcha', solved: Boolean(hcaptcha), evidence: 'hCaptcha widget' };
  }
  if (/press (&|and) hold/.test(text)) return { kind: 'press&hold', solved: false, evidence: 'a press and hold check' };
  if (/verify you are (a )?human|i'?m not a robot|are you a robot/.test(text)) return { kind: 'text', solved: false, evidence: 'the page asks to verify you are human' };
  return { kind: 'none', solved: false, evidence: 'no human check on the page' };
}
