// The replayer: our fixed code that carries a recipe out. Each step finds its target by role and
// name, acts through the core browser tools (so their stops for paying and passwords apply), and
// looks at the page. A step that does not fit ends the replay and names itself, so the agent can
// carry on by hand from where it stopped. The browser is fenced to the recipe's site throughout.
import type { Telemetry } from '../monitor/Telemetry.ts';
import type { Action, Observation, PageElement, Recipe, Replayer, Step, StepTarget, StepValue, Tool, ToolContext, ToolResult } from '../contracts.ts';
import type { Found, PageResult, Touch } from '../browser/page.ts';
import { siteOf } from '../monitor/model.ts';
import { browserTools } from '../tools/browser.ts';
import { renderPage } from '../tools/render.ts';
import { fence, onSite, PAYING, siteOfRecipe } from './check.ts';
import { describeStep } from './parse.ts';

export type ReplayerOptions = {
  /** How long wait_for and choose look for what they wait on. A page wait, not a budget. Default 10 s. */
  waitMs?: number;
  /** Time between looks while waiting. Default 250 ms. */
  pollMs?: number;
  /** Told how long each step took, from its start to the page check after it. */
  onStep?: (step: number, ms: number) => void;
  /** Each replayed step is a span under the use_recipe call: what it was, and how it ended. */
  telemetry?: Telemetry;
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

/**
 * The option a choose takes from what the page search found: an element that was not on the page
 * before (`before` holds the refs found then) and is not a field, whose name holds `value`, nearest
 * the box at `box`: below it first, above it if none is below. An option role wins over plain text.
 */
export function pickOption(found: Found[], value: string, box: { x: number; y: number }, before: ReadonlySet<string>, field: string): Found | undefined {
  const fresh = found.filter((f) => f.ref !== field && !before.has(f.ref) && !FIELD_ROLES.includes(f.role.toLowerCase()) && lower(f.name).includes(lower(value)));
  const below = fresh.filter((f) => f.y > box.y);
  const pool = below.length > 0 ? below : fresh;
  const distance = (f: Found): number => Math.hypot(f.x - box.x, f.y - box.y);
  const rank = (f: Found): number => (OPTION_ROLES.includes(f.role.toLowerCase()) ? 0 : 1);
  return [...pool].sort((a, b) => rank(a) - rank(b) || distance(a) - distance(b))[0];
}

/** How long an optional click looks for its target before the step is skipped. */
const OPTIONAL_MS = 3000;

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

/** The success text is looked for in the address, the title, the page's text and what its fields hold: a form's result is often only in its boxes. */
export const shows = (success: { text: string } | { pattern: RegExp }, page: Observation): boolean => {
  const values = page.elements.flatMap((e) => (e.value ? [e.value] : []));
  const seen = [page.url, page.title, page.text, ...values].join('\n');
  return 'pattern' in success ? success.pattern.test(seen) : seen.includes(success.text);
};

/** A step changes the page when it acts on it; wait_for after one waits for that change. */
const ACTS: Step['kind'][] = ['go_to', 'click', 'type', 'choose', 'scroll'];

/** The choose that the step at `index` opens the list for: the next step past any waits, when it is a choose. */
const chooseAfter = (steps: Step[], index: number): Extract<Step, { kind: 'choose' }> | undefined => {
  const next = steps.slice(index + 1).find((s) => s.kind !== 'wait_for');
  return next?.kind === 'choose' ? next : undefined;
};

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
      // A skipped optional click changed nothing, so the wait after it does not wait for a change.
      let skipped = false;
      // For each choose, the refs the page search found holding its value before the step that opens its list.
      const already = new Map<Step, Set<string>>();

      const use = async (name: string, args: Record<string, unknown>): Promise<void> => {
        if (ctx.signal.aborted) throw new Misfit('the task was stopped');
        const tool = core.get(name)!;
        const result: ToolResult = await tool.run(args, stepCtx);
        if (result.kind === 'needs_you') throw new Misfit(`it would need the person (${result.reason}): ${result.question} Do this step yourself`);
        if (result.kind === 'error') throw new Misfit(result.message.split('\n')[0] ?? result.errorClass);
      };
      // The page as read after the last step's check: the next step starts from it instead of reading again.
      let seen: Observation | undefined;
      const fresh = async (): Promise<Observation> => {
        const page = seen ?? (await browser.observe());
        seen = undefined;
        return page;
      };
      const find = async (t: StepTarget): Promise<PageElement> => {
        const found = findStrict((await fresh()).elements, t.role, value(t.name));
        if (typeof found === 'string') throw new Misfit(found);
        return found;
      };
      const computerOf = async () => {
        if (!ctx.computer) throw new Misfit("it needs the agent's computer, which this replay does not have");
        return ctx.computer.get().catch((error: unknown) => {
          throw new Misfit(`the agent's computer cannot be used now: ${error instanceof Error ? error.message : String(error)}`);
        });
      };
      /** Elements anywhere on the page holding the words, with their places; beyond what the element list shows. */
      const search = async (query: string): Promise<Found[]> => {
        // All the results, not the usual 20: links already on the page that hold the value rank above plain text and would crowd a new option out.
        const result = (await browser.act({ tool: 'find', query, cap: 500 } as unknown as Action)) as PageResult<{ found: Found[] }>;
        if (!result.ok) throw new Misfit(result.message.split('\n')[0] ?? result.errorClass);
        if (!result.data) throw new Misfit('this browser cannot search the page');
        return result.data.found;
      };
      const placeOf = async (ref: string): Promise<{ x: number; y: number }> => {
        const result = (await browser.act({ tool: 'probe', target: { ref }, scroll: 'none' } as unknown as Action)) as PageResult<Touch>;
        if (!result.ok || !result.data?.at) throw new Misfit('the box has no place on the page');
        return result.data.at;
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

      async function run(step: Step, previous: Step | undefined, index: number): Promise<void> {
        if (ACTS.includes(step.kind)) {
          const page = await fresh();
          before = page.fp;
          seen = page;
        }
        const opens = step.kind === 'type' || step.kind === 'click' ? chooseAfter(recipe.steps, index) : undefined;
        if (opens) already.set(opens, new Set((await search(value(opens.value))).map((f) => f.ref)));
        switch (step.kind) {
          case 'go_to': {
            const url = value(step.url);
            if (!/^https?:\/\//i.test(url)) throw new Misfit(`"${url}" is not a web address`);
            return use('navigate', { url });
          }
          case 'click': {
            if (!step.optional) return use('click', { ref: (await find(step.target)).ref });
            // Only for dismissing: a pop-up that has not come within a few seconds is not waited for.
            const name = value(step.target.name);
            const until = Date.now() + Math.min(OPTIONAL_MS, waitMs);
            let there: PageElement | undefined;
            for (;;) {
              const found = findStrict((await browser.observe()).elements, step.target.role, name);
              if (typeof found !== 'string') there = found;
              if (there || Date.now() >= until || ctx.signal.aborted) break;
              await new Promise((resolve) => setTimeout(resolve, pollMs));
            }
            if (!there) {
              skipped = true;
              return;
            }
            return use('click', { ref: there.ref });
          }
          case 'type':
            return use('type', { ref: (await find(step.target)).ref, text: value(step.value), ...(step.submit ? { submit: true } : {}) });
          case 'choose': {
            const field = await find(step.target);
            const wanted = value(step.value);
            if (isSelect(field)) return use('form_input', { ref: field.ref, value: wanted });
            const was = already.get(step);
            if (!was) throw new Misfit('no type or click before it opens the list it chooses from');
            const box = await placeOf(field.ref);
            const until = Date.now() + waitMs;
            for (;;) {
              const option = pickOption(await search(wanted), wanted, box, was, field.ref);
              if (option) {
                if (PAYING.test(option.name.toLowerCase())) throw new Misfit(`a recipe never pays; it may not click "${option.name}"`);
                return use('click', { ref: option.ref });
              }
              if (Date.now() >= until || ctx.signal.aborted) throw new Misfit(`no option holding "${wanted}" appeared after the step before it; an element already on the page is not taken`);
              await new Promise((resolve) => setTimeout(resolve, pollMs));
            }
          }
          case 'scroll':
            return use('scroll', { direction: step.direction });
          case 'wait_for': {
            const after = previous && ACTS.includes(previous.kind) && !skipped ? before : undefined;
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
          case 'save_file': {
            const computer = await computerOf();
            const read = (await browser.act({ tool: 'html', scrollToEnd: true } as unknown as Action)) as PageResult<{ html: string }>;
            if (!read.ok || !read.data) throw new Misfit(read.ok ? 'this browser cannot give its page as HTML' : read.message);
            return computer.putFile(`${computer.folder(ctx.session)}/${step.path}`, read.data.html);
          }
          case 'run_script': {
            const computer = await computerOf();
            const ran = await computer.run(ctx.session, { language: step.language ?? 'python', script: step.script });
            if (ran.exitCode !== 0) throw new Misfit(`the script ended with exit ${ran.exitCode}${ran.exitCode === 124 ? ' (still running after 60 s)' : ''}: ${ran.stderr.trim().slice(-300)}`);
            return void reads.push(ran.stdout.trim().slice(0, 8192));
          }
        }
      }

      try {
        for (const [index, step] of recipe.steps.entries()) {
          const began = Date.now();
          const once = async (): Promise<void> => {
            try {
              skipped &&= step.kind === 'wait_for';
              await run(step, recipe.steps[index - 1], index);
            } catch (err) {
              if (!(err instanceof Misfit)) throw err;
              throw new Misfit(`Step ${index + 1} of ${recipe.steps.length} (${describeStep(step)}) does not fit: ${err.message}.`);
            }
          };
          if (!opts.telemetry) await once();
          else
            await opts.telemetry.span({ kind: 'engine', name: `recipe step ${index + 1}`, attrs: { recipe: recipe.id, step: index + 1, of: recipe.steps.length, does: describeStep(step), ...(ctx.browser?.sessionId ? { where: `notte:${ctx.browser.sessionId}` } : {}) } }, async (span) => {
              span.payload({ input: step });
              try {
                await once();
                span.payload({ input: step, output: { ok: true, skipped: step.kind === 'click' && step.optional === true && skipped } });
              } catch (err) {
                span.status('error', err instanceof Error ? err.message : String(err));
                span.payload({ input: step, output: { ok: false, stop: err instanceof Error ? err.message : String(err) } });
                throw err;
              }
            });
          done = index + 1;
          const page = (seen = await browser.observe());
          if (!onSite(siteOf(page.url), site)) throw new Misfit(`Step ${index + 1} of ${recipe.steps.length} (${describeStep(step)}) left ${site} for ${page.url}.`);
          opts.onStep?.(index + 1, Date.now() - began);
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
