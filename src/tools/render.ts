// How a page, and what an action changed on it, are written for the model.
import type { Effect, PageElement } from '../contracts.ts';
import type { ElementFacts, PageRead, Popup } from '../browser/page.ts';

const elementLine = (e: PageElement): string => {
  const kind = e.role === 'textbox' && e.type && e.type !== 'text' ? ` (${e.type})` : '';
  return `${e.ref} ${e.role} "${e.name}"${kind}${e.value !== undefined ? ` = "${e.value}"` : ''}`;
};

/** One line that says a layer floats over the page and how to get out of it. */
export function renderPopup(popup: Popup): string {
  const where = popup.whole ? 'A pop-up covers the page' : 'A pop-up covers part of the page';
  const out = popup.close
    ? `Its way out looks like ${popup.close.ref} (${popup.close.name}); the Escape key may also close it.`
    : 'No close control was found in it; try the Escape key.';
  return `${where}: "${popup.text}". Clicks on what lies under it will land on it. ${out}`;
}

/** The page as the model reads it. */
export function renderPage(page: PageRead): string {
  const lines = [`Address: ${page.url}`, `Title: ${page.title}`];
  if (page.popup) lines.push(renderPopup(page.popup));
  if (page.tabCount > 1) lines.push(`Open tabs: ${page.tabCount}`);
  if (page.scrollY > 0) lines.push(`Scrolled down ${page.scrollY} px`);
  lines.push(`Elements (${page.elements.length}):`);
  for (const e of page.elements) lines.push(elementLine(e));
  lines.push('Text:', page.text || '(no text)');
  return lines.join('\n');
}

const samePage = (a: string, b: string): boolean => a.split('#')[0] === b.split('#')[0];
const NEW_TEXT_CAP = 1500;

/**
 * What changed on the page the model already saw, or undefined when the whole page should be shown
 * (a different address, or so much changed that a report would be no shorter).
 */
export function renderChange(before: PageRead, after: PageRead): string | undefined {
  if (!samePage(before.url, after.url) || before.title !== after.title) return undefined;
  const was = new Map(before.elements.map((e) => [e.ref, e]));
  const now = new Set(after.elements.map((e) => e.ref));
  const appeared = after.elements.filter((e) => !was.has(e.ref));
  const gone = before.elements.filter((e) => !now.has(e.ref));
  const changed = after.elements.filter((e) => {
    const old = was.get(e.ref);
    return old !== undefined && (old.name !== e.name || old.value !== e.value);
  });
  const oldLines = new Set(before.text.split('\n'));
  const newLines = new Set(after.text.split('\n'));
  const addedText = after.text.split('\n').filter((line) => !oldLines.has(line));
  const removedText = before.text.split('\n').filter((line) => !newLines.has(line)).length;
  const popupLine = after.popup ? [renderPopup(after.popup)] : [];
  if (appeared.length + gone.length + changed.length + addedText.length + removedText === 0) {
    const still = after.scrollY === before.scrollY ? 'Nothing on the page changed.' : `Nothing on the page changed. Scrolled to ${after.scrollY} px.`;
    return [still, ...popupLine].join('\n');
  }
  const lines = ['What changed on this page (everything else is as you last saw it):', ...popupLine];
  if (appeared.length > 0) lines.push(`Appeared (${appeared.length}):`, ...appeared.map(elementLine));
  if (changed.length > 0) lines.push(`Changed (${changed.length}):`, ...changed.map(elementLine));
  if (gone.length > 0) lines.push(`Gone (${gone.length}): ${gone.map((e) => e.ref).join(' ')}`);
  if (addedText.length > 0) lines.push('New text:', addedText.join('\n').slice(0, NEW_TEXT_CAP));
  if (removedText > 0) lines.push(`${removedText} line${removedText === 1 ? '' : 's'} of text went away.`);
  const report = lines.join('\n');
  return report.length < renderPage(after).length * 0.6 ? report : undefined;
}

// The element list puts what is on screen first, so its order (and the fingerprint) moves with a scroll. Content does not.
const contentOf = (page: PageRead): string => JSON.stringify([page.text, [...page.elements].sort((a, b) => a.ref.localeCompare(b.ref))]);

/** What the action did to the page, in the supervisor's one word. */
export function effectOf(before: PageRead | undefined, after: PageRead): Effect {
  if (!before) return 'navigated';
  if (after.tabCount > before.tabCount) return 'new_tab';
  if (!samePage(before.url, after.url)) return 'navigated';
  if (contentOf(before) !== contentOf(after)) return 'changed';
  if (before.scrollY !== after.scrollY) return 'scrolled';
  return 'none';
}

export const EFFECT_WORDS: Record<Effect, string> = {
  new_tab: 'A new tab opened.',
  navigated: 'The page is a different one.',
  changed: 'The page changed.',
  scrolled: 'The page scrolled.',
  read: 'Nothing was changed.',
  none: 'Nothing on the page changed.',
};

/** An element in a sentence: button "Count" (e12). */
export function nameElement(element: ElementFacts): string {
  if (element.frame !== undefined) return 'a frame from another site, which cannot be read from here';
  const what = element.role
    ? element.name
      ? `${element.role} "${element.name}"`
      : `an unnamed ${element.role} (${element.tag})`
    : element.name
      ? `the text "${element.name}" (${element.tag})`
      : `${/^[aeio]/.test(element.tag) ? 'an' : 'a'} ${element.tag}`;
  return element.ref ? `${what} (${element.ref})` : what;
}
