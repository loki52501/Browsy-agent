// Browsy's tools. One registry holds them all; the agent asks it for the tools of a level and a site.
//
//   family    tools                                                                  levels
//   browser   navigate click type key hover drag scroll form_input upload find       worker
//             read_page read_text screenshot zoom tabs wait, and actions (several
//             of these in one call)
//   browser   captcha (Notte's solver, else the person with a live link)             worker
//             pay (Stripe Link through Notte: the person approves, the vault fills)  worker
//             log_in (the person's login from their Notte vault), with vaults        worker
//   code      run_js (5 lines at most)                                               worker
//   computer  save_page save_responses (browser family) run_script (code family),    worker
//             with a computer
//   you       ask_user hand_over                                                     all
//   reading   read_file                                                              all
//   search    web_search (Parallel Search), with PARALLEL_API_KEY                    all
//             (the orchestrator on Claude gets Anthropic's server search instead: agent/crew.ts)
//
// The team family (start an agent, message it, wait) belongs to the agent module and is added there.
import type { Tool, ToolRegistry } from '../contracts.ts';
import { browserTools } from './browser.ts';
import { captchaTools } from './captcha.ts';
import { loginTools } from './login.ts';
import { payTools } from './pay.ts';
import type { Vaults } from '../browser/notteVault.ts';
import { computerTools } from './computer.ts';
import type { Telemetry } from '../monitor/Telemetry.ts';
import type { BrowserToolOptions } from './browser.ts';
import { readingTools } from './reading.ts';
import { createRegistry } from './registry.ts';
import { parallelSearchTool } from './search.ts';
import { youTools } from './you.ts';

export { ACTION_NAMES, MAX_CODE_LINES, browserTools, codeRefusal, forgetPage } from './browser.ts';
export type { ActionArgs, ActionName, BrowserAction, BrowserData, BrowserToolOptions } from './browser.ts';
export { actionIdOf, stopFor, stopForCode } from './gate.ts';
export type { Intent, Stop } from './gate.ts';
export { readingTools } from './reading.ts';
export { createRegistry, hostOf } from './registry.ts';
export { renderChange, renderPage, renderPopup } from './render.ts';
export { youTools } from './you.ts';
export { anthropicSearchTool, parallelSearchTool, searchEvidence, serverSearchesIn, WEB_SEARCH } from './search.ts';

export type CoreToolOptions = BrowserToolOptions & {
  /** The service gives agents a computer: workers get save_page, save_responses and run_script. */
  computer?: boolean;
  telemetry?: Telemetry;
  /** Parallel Search, for web_search. Absent (no PARALLEL_API_KEY): there is no web_search tool here. */
  search?: { apiKey: string; baseUrl?: string };
  /** Whose requests may pay with the Link wallet (see tools/pay.ts). Absent: any. */
  payer?: (chatId: number | undefined) => boolean;
  /** Each person's Notte vault, for log_in. Absent (no Notte): there is no log_in tool. */
  vaults?: Vaults;
};

/** Every built-in tool. */
export function coreTools(opts: CoreToolOptions): Tool[] {
  return [...browserTools(opts), ...captchaTools({ telemetry: opts.telemetry }), ...payTools(opts.payer ? { payer: opts.payer } : {}), ...(opts.vaults ? loginTools({ vaults: opts.vaults }) : []), ...youTools(), ...readingTools(opts), ...(opts.computer ? computerTools({ telemetry: opts.telemetry }) : []), ...(opts.search ? [parallelSearchTool({ ...opts.search, telemetry: opts.telemetry })] : [])];
}

/** A registry that starts with the built-in tools. */
export function coreRegistry(opts: CoreToolOptions & { kindOf?: (host: string) => string | undefined }): ToolRegistry {
  return createRegistry(coreTools(opts), { kindOf: opts.kindOf });
}
