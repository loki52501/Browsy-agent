// What keeps a recipe on its site and away from paying, passwords, sending and deleting. The safety
// check reads the steps before a recipe is tested; the fence holds the browser while one is replayed.
// Both only read data: nothing in a recipe is ever run as code here.
import type { ActResult, BrowserSession, CheckResult, Observation, Recipe, Step, StepValue } from '../contracts.ts';
import { siteOf } from '../monitor/model.ts';

export type Refusal = 'paying' | 'password' | 'sending' | 'deleting' | 'other_host' | 'not_one_site' | 'bad_path' | 'optional';

/** A path inside the session's folder: letters, digits, dot, dash and underscore, in folders, never "..". */
const SAFE_PATH = /^(?!.*\.\.)[A-Za-z0-9_-][A-Za-z0-9._-]*(\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/;

/** A target name that dismisses something: what an optional click may be on. */
export const DISMISSES = /\b(close|dismiss|not now|no thanks|no thank you|skip|later|got it)\b|^\s*[x×✕✖]\s*$/;

export const PAYING = /\b(pay|pays|paying|payment|payments|checkout|check out|purchase|purchases|buy now|place order|credit card|card number|cvv|cvc|billing)\b/;

/** Matched against words with identifiers split into lower-case words (`placeOrder` reads "place order"). */
const WORD_RULES: Array<{ refuses: Refusal; pattern: RegExp }> = [
  { refuses: 'paying', pattern: PAYING },
  { refuses: 'password', pattern: /\b(password|passwords|passwd|pwd|passcode|passphrase|otp|pin code)\b/ },
  { refuses: 'sending', pattern: /\b(send|sends|sending|email|emails|e mail|mailto|compose|reply|tweet|invite|post (a )?(comment|message|review|reply))\b/ },
  {
    refuses: 'deleting',
    pattern: /\b(delete|deletes|deleting|deletion|remove|removes|removing|erase|destroy|unsubscribe|deactivate|close account|cancel (order|booking|subscription|reservation|account))\b/,
  },
];

const WHY: Record<Refusal, string> = {
  paying: 'it pays or reaches a checkout',
  password: 'it handles a password',
  sending: 'it sends a message',
  deleting: 'it deletes something',
  other_host: 'it reaches another site',
  not_one_site: 'a recipe is for one site only for now',
  bad_path: 'a saved file needs a plain relative path such as pages/results.html',
  optional: 'only a click that dismisses something, such as a pop-up\'s close button, may be optional',
};

const refuse = (refuses: Refusal, found: string): CheckResult => ({ ok: false, message: `Refused (${refuses}): ${WHY[refuses]}, at "${found.trim()}".` });

/** `www.Example.com` and `example.com` are one site. */
export const siteKey = (host: string): string => host.trim().toLowerCase().replace(/^www\./, '');

/** On the site itself or one of its subdomains. */
export const onSite = (host: string | null, site: string): boolean => host !== null && (siteKey(host) === siteKey(site) || siteKey(host).endsWith(`.${siteKey(site)}`));

/** The one site a recipe may touch, or null when its scope is wider. */
export const siteOfRecipe = (recipe: Pick<Recipe, 'scope'>): string | null => (recipe.scope.kind === 'site' ? recipe.scope.host : null);

const wordsOf = (text: string): string =>
  text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .toLowerCase();

/** A target's name or a value as the check reads it: written text, or the input's name. */
const said = (value: StepValue): string => ('text' in value ? value.text : value.input);

function textsOf(step: Step): string[] {
  switch (step.kind) {
    case 'go_to':
      return [said(step.url)];
    case 'click':
      return [step.target.role, said(step.target.name)];
    case 'type':
    case 'choose':
      return [step.target.role, said(step.target.name), said(step.value)];
    case 'wait_for':
      return [...(step.target ? [step.target.role, said(step.target.name)] : []), ...(step.text ? [said(step.text)] : [])];
    case 'read':
      return step.target ? [step.target.role, said(step.target.name)] : [];
    case 'scroll':
    case 'save_file':
    case 'run_script':
      return [];
  }
}

/**
 * Reads a recipe's steps and refuses one that is not for one site, opens a written address on
 * another host, pays, handles a password, sends or deletes, or needs the computer. A match in any
 * target, value or input name counts: the check errs toward refusing. An address given as an input
 * is not known until the recipe is used, so the fence refuses it then.
 */
export function safetyCheck(recipe: Pick<Recipe, 'scope' | 'steps' | 'test' | 'inputs'>): CheckResult {
  const site = siteOfRecipe(recipe);
  if (!site) return refuse('not_one_site', recipe.scope.kind);
  if (!onSite(siteOf(recipe.test.startUrl), site)) return refuse('other_host', recipe.test.startUrl);
  for (const [index, step] of recipe.steps.entries()) {
    // A script is text for the agent's computer; it never runs here. A saved file stays in the session's folder.
    if (step.kind === 'save_file' && !SAFE_PATH.test(step.path)) return refuse('bad_path', `step ${index + 1}, ${step.path.slice(0, 80)}`);
    // The shape allows optional on click only; data that skipped the parser is held to it here.
    if ('optional' in step && step.optional !== undefined) {
      const name = step.kind === 'click' && 'text' in step.target.name ? step.target.name.text : '';
      if (step.kind !== 'click' || !DISMISSES.test(wordsOf(name))) return refuse('optional', `step ${index + 1}, ${step.kind}${name ? ` "${name}"` : ''}`);
    }
    if (step.kind === 'go_to' && 'text' in step.url && !onSite(siteOf(step.url.text), site)) return refuse('other_host', step.url.text);
    for (const text of textsOf(step)) {
      const words = wordsOf(text);
      for (const rule of WORD_RULES) {
        const found = rule.pattern.exec(words);
        if (found) return refuse(rule.refuses, `step ${index + 1}: ${found[0]}`);
      }
    }
  }
  for (const input of recipe.inputs) {
    const words = wordsOf(input.name);
    for (const rule of WORD_RULES) if (rule.pattern.test(words)) return refuse(rule.refuses, `input ${input.name}`);
  }
  return { ok: true };
}

/**
 * The browser as a replayed recipe gets it: opening a page off `site` is refused, as are typing into
 * a password field and clicking a ref whose name pays. The core tools' own stops still apply inside.
 */
export function fence(inner: BrowserSession, site: string): BrowserSession {
  let page: Observation | undefined;
  const refused = (errorClass: Refusal, message: string): ActResult => ({ ok: false, errorClass, message });
  return {
    ...(inner.liveViewUrl ? { liveViewUrl: inner.liveViewUrl } : {}),
    observe: async () => (page = await inner.observe()),
    async act(action) {
      if (action.tool === 'navigate' && !onSite(siteOf(action.url), site)) return refused('other_host', `A recipe stays on ${site}; it may not open ${action.url}.`);
      if (action.tool === 'click' || action.tool === 'type') {
        const element = page?.elements.find((e) => e.ref === action.ref);
        if (action.tool === 'type' && element?.type === 'password') return refused('password', 'A recipe never types a password.');
        if (action.tool === 'click' && element && PAYING.test(element.name.toLowerCase())) return refused('paying', `A recipe never pays; it may not click "${element.name}".`);
      }
      return inner.act(action);
    },
    close: () => inner.close(),
  };
}
