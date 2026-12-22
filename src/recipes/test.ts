// Trying a recipe before an agent may use it: the safety check over its steps, then three replays,
// each in a fresh browser, all of which must pass. `admit` is the only way a draft reaches agents:
// published switched off, tested, and switched on as a trial only when all three runs pass.
import type { BrowserProvider, Recipe, RecipeTest, RecipeTestRun, SessionId, ToolContext } from '../contracts.ts';
import { siteOf } from '../monitor/model.ts';
import { onSite, safetyCheck, siteOfRecipe } from './check.ts';
import type { FileRecipeLibrary } from './library.ts';
import type { RecipeDraft } from './parse.ts';
import { createReplayer, type ReplayerOptions } from './replay.ts';

const RUNS = 3;

/**
 * The test of one version: `run()` opens a fresh browser three times, goes to the test's start
 * address, replays the recipe with the test's inputs, and reads the final page fresh. A recipe that
 * fails the safety check is not replayed at all.
 */
export function createRecipeTest(deps: { recipe: Recipe; browser: BrowserProvider; signal?: AbortSignal; now?: () => number; replay?: ReplayerOptions }): RecipeTest {
  const { recipe, browser } = deps;
  const now = deps.now ?? Date.now;
  const signal = deps.signal ?? new AbortController().signal;
  const replayer = createReplayer(deps.replay);

  async function attempt(n: number): Promise<string | null> {
    const session = await browser.open(signal, { label: `test ${recipe.name}` });
    try {
      const opened = await session.act({ tool: 'navigate', url: recipe.test.startUrl });
      if (!opened.ok) return `Could not open ${recipe.test.startUrl}: ${opened.message}`;
      const ctx: ToolContext = { session: `recipetest-${recipe.id}-${n}` as SessionId, path: `/recipetest/${recipe.name}`, level: 'worker', signal, browser: session };
      const result = await replayer.replay(recipe, recipe.test.inputs, ctx);
      if (result.kind !== 'ok') return result.kind === 'error' ? (result.message.split('\n')[0] ?? result.errorClass) : `The replay answered ${result.kind}.`;
      const page = await session.observe();
      const site = siteOfRecipe(recipe);
      if (!site || !onSite(siteOf(page.url), site)) return `The replay ended on another site: ${page.url}`;
      return null;
    } finally {
      await session.close().catch(() => undefined);
    }
  }

  return {
    recipe,
    safetyCheck,
    async run() {
      const safe = safetyCheck(recipe);
      if (!safe.ok) return [{ n: 1, passed: false, detail: safe.message, ms: 0 }];
      const runs: RecipeTestRun[] = [];
      for (let n = 1; n <= RUNS; n++) {
        const started = now();
        const failure = await attempt(n).catch((err: unknown) => (err instanceof Error ? err.message : String(err)));
        runs.push({ n, passed: failure === null, detail: failure ?? 'passed', ms: now() - started });
      }
      return runs;
    },
    verdict: (runs) => (runs.length === RUNS && runs.every((run) => run.passed) ? 'pass' : 'fail'),
  };
}

export type Admission = { recipe: Recipe; runs: RecipeTestRun[]; verdict: 'pass' | 'fail' };

/**
 * Publishes a draft switched off, tests it, and on three passes out of three makes it a trial
 * version agents get. A draft that fails stays in the library as a draft, switched off, with its
 * runs returned to say why.
 */
export async function admit(draft: RecipeDraft, deps: { library: FileRecipeLibrary; browser: BrowserProvider; signal?: AbortSignal; replay?: ReplayerOptions }): Promise<Admission> {
  const published = await deps.library.publish({ ...draft, status: 'draft', on: false });
  const test = createRecipeTest({ recipe: published, browser: deps.browser, signal: deps.signal, replay: deps.replay });
  const runs = await test.run();
  const verdict = test.verdict(runs);
  if (verdict === 'fail') return { recipe: published, runs, verdict };
  await deps.library.setStatus(published.id, 'trial');
  await deps.library.setOn({ id: published.id }, true);
  return { recipe: { ...published, status: 'trial', on: true }, runs, verdict };
}
