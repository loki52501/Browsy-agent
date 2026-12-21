// Claude's browser toolset (`browser_toolset_20260801`) and the Browsy tools that carry out its member tools.
// Member names, parameters, result shapes and the `browser_state` block follow this page, read 2026-12-21:
//   https://platform.claude.com/docs/en/agents-and-tools/tool-use/browser-use-tool.md
import type { Tool, ToolResult } from '../contracts.ts';
import { isRecord } from './http.ts';
import type { ResultImage } from './items.ts';
import { NOT_RUN, resultImages, resultText } from './items.ts';

const BROWSER_TOOLSET = 'browser_toolset_20260801';

/** Every member of the toolset, and whether Claude is offered it when `configs` says nothing. */
const MEMBERS: Readonly<Record<string, boolean>> = {
  navigate: true,
  screenshot: true,
  zoom: true,
  left_click: true,
  right_click: true,
  middle_click: true,
  double_click: true,
  triple_click: true,
  hover: true,
  left_click_drag: true,
  left_mouse_down: true,
  left_mouse_up: true,
  mouse_move: true,
  scroll: true,
  scroll_to: true,
  type: true,
  key: true,
  hold_key: true,
  wait: true,
  read_page: true,
  find: true,
  get_page_text: true,
  form_input: true,
  file_upload: false,
  read_console: false,
  read_network: false,
  javascript_exec: false,
  new_tab: true,
  list_tabs: true,
  switch_tab: true,
  close_tab: true,
};

/** These four answer with exactly one `browser_state` block; these two must answer with a picture. */
const TAB_MEMBERS = new Set(['new_tab', 'list_tabs', 'switch_tab', 'close_tab']);
const IMAGE_MEMBERS = new Set(['screenshot', 'zoom']);

/** One member tool and the Browsy tool that carries it out. `args` turns the member's input into that tool's arguments. */
export type MemberRule = { member: string; tool: string; args: (input: Record<string, unknown>) => Record<string, unknown> };

/** Claude's `{type:'ref',ref}` or `{type:'coordinate',x,y}` as a Browsy browser tool takes it: `ref`, or `x` and `y`. */
const at = (target: unknown): Record<string, unknown> => {
  if (!isRecord(target)) return {};
  return target.type === 'ref' ? { ref: target.ref } : { x: target.x, y: target.y };
};
const defined = (args: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(args).filter(([, value]) => value !== undefined));
/** `modifiers` and `tab` have no counterpart in the click tool yet; they are passed so a trace shows what Claude asked for. */
const click = (member: string, extra: Record<string, unknown>): MemberRule => ({
  member,
  tool: 'click',
  args: (i) => defined({ ...at(i.target), ...extra, modifiers: i.modifiers, tab: i.tab_id }),
});
/** One scroll-wheel notch, in pixels. */
const NOTCH = 100;

/**
 * The default pairing, written against the tools of src/tools/browser.ts. A rule applies only when its
 * Browsy tool is among the tools of the request, and the first such rule for a member wins. A member with
 * no rule in force is switched off, and a Browsy tool no rule names (`tabs`, `actions`) is offered as a
 * plain tool. Low-level pointer members, `hold_key` and `scroll_to` have no rule: click, drag, key and find
 * cover them.
 */
export const BROWSER_RULES: readonly MemberRule[] = [
  { member: 'navigate', tool: 'navigate', args: (i) => defined({ url: i.url, tab: i.tab_id }) },
  { member: 'screenshot', tool: 'screenshot', args: (i) => defined({ tab: i.tab_id }) },
  { member: 'zoom', tool: 'zoom', args: (i) => defined({ region: i.region, tab: i.tab_id }) },
  click('left_click', {}),
  click('right_click', { button: 'right' }),
  click('middle_click', { button: 'middle' }),
  click('double_click', { count: 2 }),
  click('triple_click', { count: 3 }),
  { member: 'hover', tool: 'hover', args: (i) => defined({ ...at(i.target), tab: i.tab_id }) },
  { member: 'left_click_drag', tool: 'drag', args: (i) => defined({ from: at(i.from), to: at(i.target), tab: i.tab_id }) },
  {
    member: 'scroll',
    tool: 'scroll',
    args: (i) => defined({ ...at(i.target), direction: i.scroll_direction, pixels: (typeof i.scroll_amount === 'number' ? i.scroll_amount : 3) * NOTCH, tab: i.tab_id }),
  },
  { member: 'type', tool: 'type', args: (i) => defined({ text: i.text, tab: i.tab_id }) },
  {
    member: 'key',
    tool: 'key',
    args: (i) => defined({ keys: typeof i.text === 'string' && typeof i.repeat === 'number' && i.repeat > 1 ? Array(i.repeat).fill(i.text).join(' ') : i.text, tab: i.tab_id }),
  },
  { member: 'wait', tool: 'wait', args: (i) => ({ seconds: i.duration }) },
  { member: 'read_page', tool: 'read_page', args: () => ({}) },
  { member: 'find', tool: 'find', args: (i) => defined({ query: i.query, tab: i.tab_id }) },
  { member: 'get_page_text', tool: 'read_text', args: (i) => defined({ tab: i.tab_id }) },
  { member: 'form_input', tool: 'form_input', args: (i) => defined({ ...at(i.target), value: i.value, tab: i.tab_id }) },
  {
    member: 'file_upload',
    tool: 'upload',
    args: (i) => defined({ ...at(i.target), path: Array.isArray(i.paths) ? i.paths[0] : undefined, tab: i.tab_id }),
  },
  { member: 'javascript_exec', tool: 'run_js', args: (i) => defined({ code: i.text, tab: i.tab_id }) },
];

/**
 * The tab members on the `tabs` tool. Not in the default: a tab member's answer must be a `browser_state`
 * block, which needs the open tabs in the tool result's `data.tabs`, and the tabs tool reports them as text
 * only. Add these rules once it does.
 */
export const TAB_RULES: readonly MemberRule[] = [
  { member: 'new_tab', tool: 'tabs', args: () => ({ op: 'new' }) },
  { member: 'list_tabs', tool: 'tabs', args: () => ({ op: 'list' }) },
  { member: 'switch_tab', tool: 'tabs', args: (i) => ({ op: 'switch', tab: i.tab_id }) },
  { member: 'close_tab', tool: 'tabs', args: (i) => ({ op: 'close', tab: i.tab_id }) },
];

/** How one request's tools reach Claude: the toolset entry if any member is in force, and the rest as plain tools. */
export type ToolPlan = { toolset?: Record<string, unknown>; plain: Tool[]; rules: Map<string, MemberRule> };

export function planTools(tools: Tool[], rules: readonly MemberRule[]): ToolPlan {
  const offered = new Set(tools.map((tool) => tool.name));
  const inForce = new Map<string, MemberRule>();
  for (const rule of rules) {
    if (!(rule.member in MEMBERS)) throw new Error(`"${rule.member}" is not a member of Claude's ${BROWSER_TOOLSET}`);
    if (offered.has(rule.tool) && !inForce.has(rule.member)) inForce.set(rule.member, rule);
  }
  const carried = new Set([...inForce.values()].map((rule) => rule.tool));
  const plain = tools.filter((tool) => !carried.has(tool.name));
  if (inForce.size === 0) return { plain, rules: inForce };
  if (plain.some((tool) => tool.name === 'browser')) {
    throw new Error(`A plain tool cannot be named "browser" next to Claude's ${BROWSER_TOOLSET}. Rename it, or give it member rules.`);
  }
  const configs: Record<string, { enabled: boolean }> = {};
  for (const [member, onByDefault] of Object.entries(MEMBERS)) {
    if (inForce.has(member) !== onByDefault) configs[member] = { enabled: inForce.has(member) };
  }
  return { toolset: { type: BROWSER_TOOLSET, ...(Object.keys(configs).length > 0 ? { configs } : {}) }, plain, rules: inForce };
}

const FIELD_LIMIT = 4096;
/** Titles and addresses come from the page: no control characters or line separators, and within the API's length limit. */
const clean = (value: unknown): string => (typeof value === 'string' ? value : '').replace(/[\p{Cc}\u2028\u2029]/gu, ' ').slice(0, FIELD_LIMIT);

/**
 * The `browser_state` block for a result whose `data.tabs` lists the open tabs as `{ tab, title, url, current }`.
 * Undefined when the list is missing or would be rejected (no single current tab, an empty or repeated id).
 */
function browserState(result: ToolResult, opened: boolean): Record<string, unknown> | undefined {
  const listed = result.kind === 'ok' && isRecord(result.data) ? result.data.tabs : undefined;
  if (!Array.isArray(listed) || listed.length > 100) return undefined;
  const tabs = listed.filter(isRecord).map((tab) => ({ tab_id: clean(tab.tab), title: clean(tab.title), url: clean(tab.url), ...(tab.current === true ? { active: true } : {}) }));
  const ids = new Set(tabs.map((tab) => tab.tab_id));
  const active = tabs.filter((tab) => 'active' in tab);
  if (tabs.length !== listed.length || ids.size !== tabs.length || ids.has('')) return undefined;
  if (tabs.length > 0 && active.length !== 1) return undefined;
  if (opened && !active[0]) return undefined;
  return { type: 'browser_state', tabs, ...(opened && active[0] ? { state_changes: [{ type: 'tab_opened', tab_id: active[0].tab_id }] } : {}) };
}

const HALTED = 'Not executed: an earlier action in this turn failed.';
const imageBlock = (image: ResultImage): Record<string, unknown> => ({
  type: 'image',
  source: { type: 'base64', media_type: image.mime, data: image.base64 },
});

/** The `tool_result` block that answers a call. `member` is set when the call was a member of the browser toolset. */
export function toolResultBlock(id: string, result: ToolResult, member?: string): Record<string, unknown> {
  const base = { type: 'tool_result', tool_use_id: id, ...(member ? { toolset_name: 'browser' } : {}) };
  if (member && result === NOT_RUN) return { ...base, content: HALTED, is_error: true };
  const { text, isError } = resultText(result);
  if (isError) return { ...base, content: text, is_error: true };
  const images = resultImages(result).map(imageBlock);
  if (!member) return { ...base, content: images.length > 0 ? [{ type: 'text', text }, ...images] : text };

  const state = browserState(result, member === 'new_tab');
  if (TAB_MEMBERS.has(member)) {
    return state ? { ...base, content: [state] } : { ...base, content: `${text}\n(The tab list did not come in a form that can be reported, so this answer is marked as an error.)`, is_error: true };
  }
  if (IMAGE_MEMBERS.has(member) && images.length === 0) return { ...base, content: `${text}\n(No picture was captured.)`, is_error: true };
  return { ...base, content: [{ type: 'text', text }, ...images, ...(state ? [state] : [])] };
}
