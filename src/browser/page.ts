// The browser's full set of actions: a superset of the slice-1 Action union, carried by the same
// act() so every command is one engine span and passes through anything that wraps a session.
import type { Action, BrowserProvider, BrowserSession, Observation, OpenOptions, Target } from '../contracts.ts';
import type { Found, Popup, Touch, HumanCheck } from './inpage.ts';
import type { Point } from './pointer.ts';

export type { ElementFacts, FieldFacts, Found, Popup, Touch } from './inpage.ts';
export type { Point } from './pointer.ts';

/** A rectangle of the page view, in CSS pixels. */
export type Region = { x: number; y: number; width: number; height: number };

/** A picture of `region`. `width` and `height` are the image's own pixels. */
export type Shot = { mime: 'image/png'; base64: string; width: number; height: number; region: Region };

export type TabInfo = { tab: string; url: string; title: string; current: boolean };
export type PageText = { url: string; title: string; text: string; offset: number; total: number };
export type SavedResponse = { url: string; status: number; mime: string; body: string; bytes: number };
export type FilePayload = { name: string; mime: string; base64: string };

/** The page as read, with the pop-up floating over it when there is one. */
export type PageRead = Observation & { popup?: Popup };

export type PageAction =
  | Action
  /**
   * Reads what a target is and what a pointer would hit there. Touches nothing. A ref is scrolled to the
   * middle of the view unless `scroll` says to move it only as far as needed, or not at all.
   */
  | { tool: 'probe'; target: Target | 'focus'; scroll?: 'center' | 'nearest' | 'none' }
  | { tool: 'click_at'; x: number; y: number; button?: 'left' | 'right' | 'middle'; count?: number }
  | { tool: 'hover'; x: number; y: number }
  | { tool: 'drag'; from: Point; to: Point }
  /** Click a point, then replace the text of whatever took focus. */
  | { tool: 'type_at'; x: number; y: number; text: string; submit?: boolean }
  /** Type at the caret of whatever has focus. */
  | { tool: 'insert_text'; text: string; submit?: boolean }
  | { tool: 'key'; keys: string }
  | { tool: 'wheel'; x: number; y: number; dx: number; dy: number }
  | { tool: 'set_value'; ref: string; value: string | boolean }
  /** `ref` may be the file input, its button or its label; without it the page must have exactly one file input. */
  | { tool: 'set_files'; ref?: string; files: FilePayload[] }
  | { tool: 'screenshot'; region?: Region }
  /** `cap` raises the number of results from the usual 20, up to 500: a recipe's choose needs them all. */
  | { tool: 'find'; query: string; cap?: number }
  | { tool: 'read_text'; offset?: number }
  /** The page as it stands now as HTML, password fields blank; `scrollToEnd` first scrolls until the page stops growing, then back. */
  | { tool: 'html'; scrollToEnd?: boolean }
  /**
   * The page's own data: responses it received whose address contains `match`, on its own site, JSON or
   * text, at most 50 and 8 MB. Never headers or cookies. Refused while the page has a filled password field.
   */
  | { tool: 'responses'; match: string }
  /** Whether the page shows a human check, of what kind, and whether it is already passed. Reads the page, changes nothing. */
  | { tool: 'human_check' }
  | { tool: 'tabs'; op: 'list' | 'new' | 'switch' | 'close'; tab?: string; url?: string }
  | { tool: 'history'; direction: 'back' | 'forward' };

/** What the reading actions return beside their text. */
export type PageData = {
  probe: Touch;
  screenshot: Shot;
  find: { total: number; found: Found[] };
  read_text: PageText;
  html: { html: string; url: string; title: string; scrolls: number };
  tabs: TabInfo[];
  responses: { responses: SavedResponse[] };
  human_check: HumanCheck;
};

export type PageResult<D = unknown> = { ok: true; output?: string; data?: D } | { ok: false; errorClass: string; message: string };

export interface PageSession extends BrowserSession {
  observe(): Promise<PageRead>;
  act<A extends PageAction>(action: A): Promise<PageResult<A['tool'] extends keyof PageData ? PageData[A['tool']] : undefined>>;
}

/** A provider whose sessions take the full set of actions. */
export interface PageProvider extends BrowserProvider {
  open(signal?: AbortSignal, opts?: OpenOptions): Promise<PageSession>;
}
