// Browsy's tools. One registry holds them all; the agent asks it for the tools of a level and a site.
//
//   family    tools                                                                  levels
//   browser   navigate click type key hover drag scroll form_input upload find       worker
//             read_page read_text screenshot zoom tabs wait, and actions (several
//             of these in one call)
//   code      run_js (5 lines at most)                                               worker
//   you       ask_user hand_over                                                     all
//   reading   read_file                                                              all
//
// The team family (start an agent, message it, wait) belongs to the agent module and is added there.
import type { Tool, ToolRegistry } from '../contracts.ts';
import { browserTools } from './browser.ts';
import type { BrowserToolOptions } from './browser.ts';
import { readingTools } from './reading.ts';
import { createRegistry } from './registry.ts';
import { youTools } from './you.ts';

export { ACTION_NAMES, MAX_CODE_LINES, browserTools, codeRefusal, forgetPage } from './browser.ts';
export type { ActionArgs, ActionName, BrowserAction, BrowserData, BrowserToolOptions } from './browser.ts';
export { actionIdOf, stopFor, stopForCode } from './gate.ts';
export type { Intent, Stop } from './gate.ts';
export { readingTools } from './reading.ts';
export { createRegistry, hostOf } from './registry.ts';
export { renderChange, renderPage, renderPopup } from './render.ts';
export { youTools } from './you.ts';

export type CoreToolOptions = BrowserToolOptions;

/** Every built-in tool. */
export function coreTools(opts: CoreToolOptions): Tool[] {
  return [...browserTools(opts), ...youTools(), ...readingTools(opts)];
}

/** A registry that starts with the built-in tools. Learned tools are added to it by the tool library. */
export function coreRegistry(opts: CoreToolOptions & { kindOf?: (host: string) => string | undefined }): ToolRegistry {
  return createRegistry(coreTools(opts), { kindOf: opts.kindOf });
}
