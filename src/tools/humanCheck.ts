// Getting past a human check, from what the page itself shows. Used by captcha, log_in and any tool that
// sends a form: a check is solved only when one is there, with the provider's solver for its kind, and
// the page is read again to confirm it passed. A whole-page "Just a moment" check is waited out first,
// since it usually clears by itself.
import type { HumanCheck } from '../browser/inpage.ts';
import type { BrowserSession } from '../contracts.ts';

type Acting = BrowserSession & { act?: (action: { tool: 'human_check' }) => Promise<{ ok: boolean; data?: unknown }> };

/** Notte's captcha_type for each kind the page shows; a check known only by its words is left to Notte to find. */
const NOTTE_TYPE: Record<HumanCheck['kind'], string | undefined> = {
  none: undefined,
  interstitial: 'cloudflare',
  cloudflare: 'cloudflare',
  recaptcha: 'recaptcha',
  hcaptcha: 'hcaptcha',
  'press&hold': 'press&hold',
  text: undefined,
};

const INTERSTITIAL_WAIT_MS = 20_000;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The page's human check, or undefined when this browser cannot tell (then the solver is asked blind). */
export async function readCheck(browser: BrowserSession | undefined): Promise<HumanCheck | undefined> {
  const act = (browser as Acting | undefined)?.act;
  if (!act) return undefined;
  const read = await act.call(browser, { tool: 'human_check' }).catch(() => undefined);
  return read?.ok ? (read.data as HumanCheck) : undefined;
}

/** A check that stops the page: present and not yet passed. */
export const blocks = (check: HumanCheck | undefined): boolean => check !== undefined && check.kind !== 'none' && !check.solved;

export type Past = { passed: boolean; how: string; notte?: { solved: boolean; message: string; code: string | null } };

/** Gets past the page's human check if it has one. `wait` bounds the wait for a whole-page check (tests set it short). */
export async function getPast(browser: BrowserSession | undefined, opts: { waitMs?: number; pollMs?: number } = {}): Promise<Past> {
  let check = await readCheck(browser);
  if (check && !blocks(check)) return { passed: true, how: check.kind === 'none' ? 'there is no human check on this page' : 'the human check is already passed' };
  if (check?.kind === 'interstitial') {
    for (const until = Date.now() + (opts.waitMs ?? INTERSTITIAL_WAIT_MS); Date.now() < until && check?.kind === 'interstitial'; ) {
      await sleep(opts.pollMs ?? 1000);
      check = await readCheck(browser);
    }
    if (!blocks(check)) return { passed: true, how: 'the whole-page check cleared by itself' };
  }
  if (!browser?.solveCaptcha) return { passed: false, how: 'this browser has no solver' };
  const notte = await browser.solveCaptcha(check ? NOTTE_TYPE[check.kind] : undefined).catch((error: unknown) => ({ solved: false, message: error instanceof Error ? error.message : String(error), code: null }));
  // The page has the last word: the solver's yes counts only if the check is gone or passed.
  const after = await readCheck(browser);
  const passed = after ? !blocks(after) : notte.solved;
  return { passed, how: passed ? 'the human check was solved' : `the ${check?.evidence ?? 'human check'} was not solved`, notte };
}
