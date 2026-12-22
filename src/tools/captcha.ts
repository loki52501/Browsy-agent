// The worker's one tool for a human check (a CAPTCHA, "verify you are human", press-and-hold). The
// agent only calls it and goes on when it returns; what it does inside is not the agent's business:
//   1. it asks the browser's provider to solve the check (Notte's captcha_solve); solved, it returns at once;
//   2. not solved, it hands the page to the person: they get a live link to the browser in their own
//      chat (the runner sends it, src/runner.ts), and their reply comes back as the call's result.
// Notte solves CAPTCHAs in the background, but only its own actions wait for that; ours drive the
// browser over CDP, so the solve is asked for here.
import type { Telemetry } from '../monitor/Telemetry.ts';
import type { Tool, ToolResult } from '../contracts.ts';
import { forgetPage } from './browser.ts';
import { actionIdOf } from './gate.ts';
import { mismatch, obj } from './schema.ts';

export const CAPTCHA_TOOL = 'captcha';
const INPUTS = obj({}, []);
const CONTINUE = 'The human check is done. Read the page and go on.';

export function captchaTools(opts: { telemetry?: Telemetry } = {}): Tool[] {
  const check: Tool['check'] = (args) => {
    const problem = mismatch(INPUTS, args);
    return problem ? { ok: false, message: problem } : { ok: true };
  };
  const captcha: Tool = {
    name: CAPTCHA_TOOL,
    description: 'Get past a human check (a CAPTCHA, "verify you are human", press and hold) that blocks the page. Call it and wait: it returns when the page can be used, then read the page and go on.',
    inputs: INPUTS,
    family: 'browser',
    levels: ['worker'],
    scope: { kind: 'everywhere' },
    needsYes: false,
    answersLater: false,
    check,
    async run(args, ctx): Promise<ToolResult> {
      const checked = check(args, ctx);
      if (!checked.ok) return { kind: 'error', errorClass: 'bad_args', message: checked.message };
      const actionId = actionIdOf(CAPTCHA_TOOL, args);
      const solved = ctx.browser?.solveCaptcha ? await ctx.browser.solveCaptcha().catch(() => null) : null;
      // What Notte said goes on the tool's span (scrubbed like every span), so a failed check can be told apart from a missing one.
      if (solved) opts.telemetry?.annotate({ solved: solved.solved, notteCode: solved.code ?? '', notteSaid: solved.message.slice(0, 200) });
      if (solved?.solved) return { kind: 'ok', output: CONTINUE };
      // The person's reply comes back to the worker as this call's result; the page they used is read fresh.
      if (ctx.browser) forgetPage(ctx.browser);
      return {
        kind: 'needs_you',
        reason: 'question',
        question: 'The page has a human check (CAPTCHA) I could not get past. I sent you a live link to the browser: please do the check there, then reply here so I can go on.',
        actionId,
      };
    },
  };
  return [captcha];
}
