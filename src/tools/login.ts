// log_in: fills a site's login from the person's vault. Notte types the values inside the browser from
// its placeholders, so neither the agent nor the model ever holds the password, and the password stop
// of the typing tools (gate.ts) is not involved: the agent types nothing. When the vault has no login
// for the site, the tool asks the person for it as fields (channels/loginReply.ts takes the reply into
// the vault), and the agent calls it again once they have answered.
import type { Tool, ToolResult, VaultField } from '../contracts.ts';
import type { Vaults } from '../browser/notteVault.ts';
import { loginQuestion } from '../channels/loginReply.ts';
import { forgetPage } from './browser.ts';
import { actionIdOf } from './gate.ts';
import { hostOf } from './registry.ts';
import { mismatch, obj, str } from './schema.ts';

export const LOG_IN_TOOL = 'log_in';
const INPUTS = obj(
  {
    user_field: str('The ref of the username or email field, such as e12.'),
    password_field: str('The ref of the password field.'),
    code_field: str('The ref of a 2FA code field, when the page asks for an authenticator code.'),
    submit: str('The ref of the button that logs in, to press once the fields are filled.'),
  },
  [],
);
const fail = (errorClass: string, message: string): ToolResult => ({ kind: 'error', errorClass, message });

/** What a human check looks like on a page read: its words, or the frames of the usual check providers. */
const HUMAN_CHECK = /verify you are human|i'?m not a robot|challenges\.cloudflare\.com|turnstile|recaptcha|hcaptcha/i;

export function loginTools(opts: { vaults: Vaults }): Tool[] {
  const check: Tool['check'] = (args) => {
    const problem = mismatch(INPUTS, args);
    if (problem) return { ok: false, message: problem };
    if (!args.user_field && !args.password_field && !args.code_field) return { ok: false, message: 'Give the ref of at least one field: user_field, password_field or code_field.' };
    return { ok: true };
  };
  const tool: Tool = {
    name: LOG_IN_TOOL,
    description:
      "Log in to the site on the page with the person's own login, from their vault: give the refs of the login form's fields, and of its button. Never type a password yourself. When the vault has no login for this site, it asks the person for it and you wait; once they answer, call log_in again.",
    inputs: INPUTS,
    family: 'browser',
    levels: ['worker'],
    scope: { kind: 'everywhere' },
    needsYes: false,
    answersLater: false,
    check,
    async run(args, ctx): Promise<ToolResult> {
      const checked = check(args, ctx);
      if (!checked.ok) return fail('bad_args', checked.message);
      const browser = ctx.browser;
      if (!browser?.vaultFill || ctx.chatId === undefined) return fail('cannot_log_in', 'This browser has no vault to log in from. Hand the login over to the person with hand_over.');
      const page = await browser.observe();
      const host = hostOf(page.url);
      const name = await opts.vaults.stored(ctx.chatId, host);
      if (!name) return { kind: 'needs_you', reason: 'question', question: loginQuestion(host, { code: Boolean(args.code_field) }), actionId: actionIdOf(LOG_IN_TOOL, args, undefined) };
      const fields: [string, VaultField][] = [
        ...(args.user_field ? [[String(args.user_field), name] as [string, VaultField]] : []),
        ...(args.password_field ? [[String(args.password_field), 'password'] as [string, VaultField]] : []),
        ...(args.code_field ? [[String(args.code_field), 'mfa'] as [string, VaultField]] : []),
      ];
      for (const [ref, field] of fields) {
        const filled = await browser.vaultFill(field, `[data-browsy-ref="${ref.replace(/[^\w-]/g, '')}"]`);
        if (!filled.ok) {
          forgetPage(browser);
          return fail('not_filled', `The ${field} from the vault did not go into ${ref}: ${filled.message}`);
        }
      }
      forgetPage(browser);
      // A login form can carry its own human check (a "Verify you are human" box, Cloudflare Turnstile,
      // reCAPTCHA, hCaptcha): it is solved before the press, or the press does nothing.
      let humanCheck = 'no human check';
      if (args.submit && HUMAN_CHECK.test(JSON.stringify(await browser.observe())) && browser.solveCaptcha) {
        const solved = await browser.solveCaptcha().catch(() => null);
        forgetPage(browser);
        if (!solved?.solved) return { kind: 'error', errorClass: 'blocked', message: `The login is filled in from the vault, but the form's human check could not be solved (${solved?.message ?? 'no answer'}). Call captcha, then press ${String(args.submit)}.` };
        humanCheck = 'its human check solved';
      }
      if (args.submit) {
        const pressed = await browser.act({ tool: 'click', ref: String(args.submit) });
        if (!pressed.ok) return fail('not_submitted', `The login is filled in, but ${String(args.submit)} could not be pressed: ${pressed.message}`);
      }
      return { kind: 'ok', output: `log_in: filled the login for ${host} from the person's vault${args.submit ? `, ${humanCheck}, and pressed the button` : ''}. Read the page to see whether it worked; if a human check is showing now, call captcha, then press the button again.` };
    },
  };
  return [tool];
}
