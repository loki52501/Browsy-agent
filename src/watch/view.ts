// What CATScan's Fixer screen shows: the monitor's flags, the fixes the fixer made from them, and the
// recipes and site notes in the library. Read from the stores as they are; the panel scrubs it.
import { createHash } from 'node:crypto';
import type { Fix, FixId, Flag, Recipe, RecipeId, SiteNote, TaskId } from '../contracts.ts';
import type { FileRecipeLibrary } from '../recipes/library.ts';
import type { Run } from './traces.ts';

export type RecipeRow = {
  id: RecipeId;
  name: string;
  version: number;
  site: string | null;
  description: string;
  status: Recipe['status'];
  on: boolean;
  uses: number;
  passed: number;
  fix: FixId | null;
};

/** A recipe's three test runs, read from the repair trace's recipe_test span. */
export type RecipeTestRow = { verdict: string; runs: string[] };

export type FixRow = Fix & {
  /** The repair's own trace. */
  trace: string;
  task: TaskId | null;
  site: string | null;
  /** When its flag was raised: a fix keeps no time of its own. */
  at: number | null;
  recipe: RecipeRow | null;
  test: RecipeTestRow | null;
};

/** `key` names the note for removal: the text shown is scrubbed, so it cannot. */
export type NoteRow = SiteNote & { key: string; droppedAt?: number };

const noteKey = (n: SiteNote): string => createHash('sha256').update(JSON.stringify([n.site, n.at, n.text])).digest('hex').slice(0, 24);
const noteRow = <N extends SiteNote>(n: N): N & { key: string } => ({ ...n, key: noteKey(n) });

export type FixerView = { on: boolean; flags: Flag[]; fixes: FixRow[]; recipes: RecipeRow[]; notes: NoteRow[]; dropped: NoteRow[] };

export type FixerViewDeps = {
  /** BROWSY_WATCH=on. Off: no flags or fixes, the library still shows. */
  on: boolean;
  flags?: () => Flag[];
  fixes?: () => Fix[];
  library: FileRecipeLibrary;
  getTrace?: (trace: string) => Promise<Run | null>;
};

/** Rows of each list shown, newest first. */
const SHOWN = 200;

export const repairTraceOf = (flag: string): string => `fix-${flag}`;

const recipeRow = (r: Recipe): RecipeRow => ({
  id: r.id,
  name: r.name,
  version: r.version,
  site: r.scope.kind === 'site' ? r.scope.host : null,
  description: r.description,
  status: r.status,
  on: r.on,
  uses: r.score.uses,
  passed: r.score.passed,
  fix: r.from.fix ?? null,
});

async function testOf(getTrace: FixerViewDeps['getTrace'], trace: string): Promise<RecipeTestRow | null> {
  const span = (await getTrace?.(trace).catch(() => null))?.spans.find((s) => s.name === 'recipe_test');
  if (!span) return null;
  const runs = Array.isArray(span.attrs.runs) ? span.attrs.runs.map(String) : [];
  return { verdict: typeof span.attrs.verdict === 'string' ? span.attrs.verdict : span.status, runs };
}

export async function fixerView(deps: FixerViewDeps): Promise<FixerView> {
  const all = deps.flags?.() ?? [];
  const flagOf = new Map(all.map((f) => [f.id, f]));
  const recipes = deps.library.versions().map(recipeRow);
  const fixes = await Promise.all(
    (deps.fixes?.() ?? [])
      .map((fix) => ({ fix, flag: flagOf.get(fix.flag) }))
      .sort((a, b) => (b.flag?.at ?? 0) - (a.flag?.at ?? 0))
      .slice(0, SHOWN)
      .map(async ({ fix, flag }): Promise<FixRow> => {
        const trace = repairTraceOf(fix.flag);
        return {
          ...fix,
          trace,
          task: flag?.task ?? null,
          site: flag?.site ?? null,
          at: flag?.at ?? null,
          // A copy: the scrubber reads a second reference to one object as a cycle.
          recipe: structuredClone(recipes.filter((r) => r.fix === fix.id).at(-1)) ?? null,
          test: fix.kind === 'recipe' ? await testOf(deps.getTrace, trace) : null,
        };
      }),
  );
  return {
    on: deps.on,
    flags: all.sort((a, b) => b.at - a.at).slice(0, SHOWN),
    fixes,
    recipes: recipes.sort((a, b) => a.name.localeCompare(b.name) || b.version - a.version),
    notes: deps.library.notes().toReversed().map(noteRow),
    dropped: deps.library.dropped().toReversed().map(noteRow),
  };
}

/** Retires every version of a recipe, so no agent gets it again; the library keeps the versions and the retirement. */
export async function removeRecipe(library: FileRecipeLibrary, name: string): Promise<{ ok: boolean; message: string }> {
  const live = library.versions(name).filter((r) => r.status !== 'retired');
  if (live.length === 0) return { ok: false, message: `No recipe "${name}" is in use.` };
  await library.retire(name);
  return { ok: true, message: `Recipe "${name}" is retired (${live.length} version(s)); no agent gets it now.` };
}

/** Takes out the note in use whose `key` (from the view) this is. */
export async function removeNote(library: FileRecipeLibrary, key: string): Promise<{ ok: boolean; message: string }> {
  const note = library.notes().find((n) => noteKey(n) === key);
  if (!note || !(await library.dropNote(note))) return { ok: false, message: 'No such site note is in use.' };
  return { ok: true, message: `The site note for ${note.site} from ${new Date(note.at).toISOString()} is taken out; no agent gets it now.` };
}
