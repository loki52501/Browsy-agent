// The replayer: our fixed code that carries a recipe out. Each step finds its target by role and
// name, acts through the core browser tools (so their stops for paying and passwords apply), and
// looks at the page. A step that does not fit ends the replay and names itself, so the agent can
// carry on by hand from where it stopped. The browser is fenced to the recipe's site throughout.
import type { Observation, PageElement, Recipe, Replayer, Step, StepTarget, StepValue, Tool, ToolContext, ToolResult } from '../contracts.ts';
import { siteOf } from '../monitor/model.ts';
import { browserTools } from '../tools/browser.ts';
import { renderPage } from '../tools/render.ts';
import { fence, onSite, siteOfRecipe } from './check.ts';
import { describeStep } from './parse.ts';

export type ReplayerOptions = {
  /** How long wait_for and choose look for what they wait on. A page wait, not a budget. Default 10 s. */
  waitMs?: number;
  /** Time between looks while waiting. Default 250 ms. */
  pollMs?: number;
};

/** Thrown inside a replay when a step does not fit; caught once and turned into the stop. */
class Misfit extends Error {}

const norm = (text: string): string => text.replace(/\s+/g, ' ').trim();
const lower = (text: string): string => norm(text).toLowerCase();
const sameRole = (element: PageElement, role: string): boolean => element.role.toLowerCase() === role.trim().toLowerCase();

/** Exact role and name first, then a single partial match; anything else does not fit. */
export function findStrict(elements: PageElement[], role: string, name: string): PageElement | string {
  const said = `${role} "${name}"`;
  const exact = elements.filter((e) => sameRole(e, role) && norm(e.name) === norm(name));
  if (exact.length === 1) return exact[0]!;
  if (exact.length > 1) return `${exact.length} elements are ${said}`;
  const partial = elements.filter((e) => sameRole(e, role) && lower(e.name).includes(lower(name)));
  if (partial.length === 1) return partial[0]!;
  return partial.length === 0 ? `there is no ${said} on the page` : `${partial.length} elements partly match ${said} and none exactly`;
}

const OPTION_ROLES = ['option', 'menuitem', 'menuitemradio', 'treeitem', 'gridcell', 'listitem'];
const FIELD_ROLES = ['textbox', 'searchbox', 'combobox', 'spinbutton'];

/** The first listed option whose name contains `value`: an option role first, then any element that is not a field. */
export function findOption(elements: PageElement[], value: string, field?: PageElement): PageElement | undefined {
  const holds = (e: PageElement): boolean => e.ref !== field?.ref && lower(e.name).includes(lower(value));
  return elements.find((e) => holds(e) && OPTION_ROLES.includes(e.role.toLowerCase())) ?? elements.find((e) => holds(e) && !FIELD_ROLES.includes(e.role.toLowerCase()) && e.type === undefined);
}

/** A select box takes form_input; a typed box with a list under it takes a click on the option. */
const isSelect = (element: PageElement): boolean => (element.role === 'combobox' || element.role === 'listbox') && element.type === undefined;

/**
 * The success text for a use with these inputs. The test's success may hold the test's input values
 * ("You searched for laptop"); each such value is swapped for the value given now.
 */
export function successFor(recipe: Pick<Recipe, 'test'>, inputs: Record<string, string>): { text: string } | { pattern: RegExp } {
  const swaps = Object.entries(recipe.test.inputs).filter(([name, was]) => was !== '' && inputs[name] !== undefined && inputs[name] !== was);
  const regex = /^\/(.+)\/([a-z]*)$/s.exec(recipe.test.success);
  if (regex) {
    const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    let source = regex[1]!;
    for (const [name, was] of swaps) source = source.split(escape(was)).join(escape(inputs[name]!));
    return { pattern: new RegExp(source, regex[2]) };
  }
  let text = recipe.test.success;
  for (const [name, was] of swaps) text = text.split(was).join(inputs[name]!);
  return { text };
}

export const shows = (success: { text: string } | { pattern: RegExp }, page: Observation): boolean => {
  const seen = `${page.url}\n${page.title}\n${page.text}`;
  return 'pattern' in success ? success.pattern.test(seen) : seen.includes(success.text);
};

/** A step changes the page when it acts on it; wait_for after one waits for that change. */
const ACTS: Step['kind'][] = ['go_to', 'click', 'type', 'choose', 'scroll'];

export function createReplayer(opts: ReplayerOptions = {}): Replayer {
  const waitMs = opts.waitMs ?? 10_000;
  const pollMs = opts.pollMs ?? 250;
  // filesDir is for uploads, which no step does.
  const core = new Map<string, Tool>(browserTools({ filesDir: '' }).map((tool) => [tool.name, tool]));

  return {
    async replay(recipe, inputs, ctx) {
      const site = siteOfRecipe(recipe);
      if (!site) return { kind: 'error', errorClass: 'not_one_site', message: `Recipe ${recipe.id} is not for one site, so it is not replayed.` };
      if (!ctx.browser) return { kind: 'error', errorClass: 'no_browser', message: 'A recipe needs a browser.' };
      const browser = fence(ctx.browser, site);
      const stepCtx: ToolContext = { ...ctx, browser };
      const value = (v: StepValue): string => {
        if ('text' in v) return v.text;
        const given = inputs[v.input];
        if (given === undefined) throw new Misfit(`the input "${v.input}" was not given`);
        return given;
      };
      const reads: string[] = [];
      let before: string | undefined;
      let done = 0;

      const use = async (name: string, args: Record<string, unknown>): Promise<void> => {
        if (ctx.signal.aborted) throw new Misfit('the task was stopped');
        const tool = core.get(name)!;
        const result: ToolResult = await tool.run(args, stepCtx);
        if (result.kind === 'needs_you') throw new Misfit(`it would need the person (${result.reason}): ${result.question} Do this step yourself`);
        if (result.kind === 'error') throw new Misfit(result.message.split('\n')[0] ?? result.errorClass);
      };
      const find = async (t: StepTarget): Promise<PageElement> => {
        const found = findStrict((await browser.observe()).elements, t.role, value(t.name));
        if (typeof found === 'string') throw new Misfit(found);
        return found;
      };
      const waitUntil = async <T>(look: (page: Observation) => T | undefined, why: () => string): Promise<T> => {
        const until = Date.now() + waitMs;
        for (;;) {
          const page = await browser.observe();
          const got = look(page);
          if (got !== undefined) return got;
          if (Date.now() >= until || ctx.signal.aborted) throw new Misfit(why());
          await new Promise((resolve) => setTimeout(resolve, pollMs));
        }
      };

      async function run(step: Step, previous: Step | undefined): Promise<void> {
        if (ACTS.includes(step.kind)) before = (await browser.observe()).fp;
        switch (step.kind) {
          case 'go_to': {
            const url = value(step.url);
            if (!/^https?:\/\//i.test(url)) throw new Misfit(`"${url}" is not a web address`);
            return use('navigate', { url });
          }
          case 'click':
            return use('click', { ref: (await find(step.target)).ref });
          case 'type':
            return use('type', { ref: (await find(step.target)).ref, text: value(step.value), ...(step.submit ? { submit: true } : {}) });
          case 'choose': {
            const field = await find(step.target);
            const wanted = value(step.value);
            if (isSelect(field)) return use('form_input', { ref: field.ref, value: wanted });
            const option = await waitUntil((page) => findOption(page.elements, wanted, field), () => `no option holding "${wanted}" appeared`);
            return use('click', { ref: option.ref });
          }
          case 'scroll':
            return use('scroll', { direction: step.direction });
          case 'wait_for': {
            const after = previous && ACTS.includes(previous.kind) ? before : undefined;
            const name = step.target ? value(step.target.name) : undefined;
            const text = step.text ? value(step.text) : undefined;
            let changed = after === undefined;
            await waitUntil(
              (page) => {
                changed ||= page.fp !== after;
                const has = (!step.target || page.elements.some((e) => sameRole(e, step.target!.role) && lower(e.name).includes(lower(name!)))) && (text === undefined || page.text.includes(text));
                return changed && has ? true : undefined;
              },
              () => (!changed ? `the page did not change after step ${done}` : step.target ? `${step.target.role} "${name}" did not appear` : `the text "${text}" did not appear`),
            );
            return;
          }
          case 'read': {
            if (!step.target) return void reads.push((await browser.observe()).text);
            const element = await find(step.target);
            return void reads.push(element.value ?? element.name);
          }
          case 'save_file':
          case 'run_script':
            throw new Misfit("it needs the agent's computer, which is not built yet");
        }
      }

      try {
        for (const [index, step] of recipe.steps.entries()) {
          try {
            await run(step, recipe.steps[index - 1]);
          } catch (err) {
            if (!(err instanceof Misfit)) throw err;
            throw new Misfit(`Step ${index + 1} of ${recipe.steps.length} (${describeStep(step)}) does not fit: ${err.message}.`);
          }
          done = index + 1;
          const page = await browser.observe();
          if (!onSite(siteOf(page.url), site)) throw new Misfit(`Step ${index + 1} of ${recipe.steps.length} (${describeStep(step)}) left ${site} for ${page.url}.`);
        }
        const page = await browser.observe();
        const success = successFor(recipe, inputs);
        if (!shows(success, page)) throw new Misfit(`All ${recipe.steps.length} steps ran, but the page does not show ${'text' in success ? `"${success.text}"` : success.pattern}.`);
        const output = [`Recipe ${recipe.id} done: ${recipe.steps.length} steps. Now at ${page.url} "${page.title}".`, ...reads.map((r, n) => `Read ${n + 1}:\n${r}`), '', renderPage(page)].join('\n');
        return { kind: 'ok', output, data: { recipe: recipe.id, steps: recipe.steps.length, reads } };
      } catch (err) {
        if (!(err instanceof Misfit)) throw err;
        const page = await browser.observe().catch(() => undefined);
        const where = done === 0 ? 'No step was done.' : `Steps 1 to ${done} were done; the page is as step ${done} left it.`;
        return { kind: 'error', errorClass: 'recipe_step', message: [`Recipe ${recipe.id} stopped. ${err.message} ${where} Carry on by hand.`, ...(page ? ['', renderPage(page)] : [])].join('\n') };
      }
    },
  };
}
