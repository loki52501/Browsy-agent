// The recipe library: recipes and site notes for the next agent on a site. Kept as an append-only
// log, so a published version is never rewritten: a change to a recipe is a new version, and what
// does change over a version's life (status, score, its switch) is a later line. Every recipe is
// parsed on the way in, from publish and from the file alike.
import type { Recipe, RecipeId, RecipeLibrary, RecipeStatus, SiteNote } from '../contracts.ts';
import { openLog, type LogPlace } from '../watch/jsonl.ts';
import { siteKey } from './check.ts';
import { parseRecipeDraft } from './parse.ts';

const STATUSES: RecipeStatus[] = ['draft', 'trial', 'trusted', 'retired'];

/** One line of the library's log. */
export type LibraryEntry =
  | { t: 'recipe'; recipe: Recipe }
  | { t: 'status'; id: RecipeId; status: RecipeStatus }
  | { t: 'score'; id: RecipeId; passed: boolean }
  | { t: 'on'; id: RecipeId | 'all'; on: boolean }
  | { t: 'note'; note: SiteNote }
  /** The owner took a bad note out (CATScan's Fixer screen): it stays in the log, and agents no longer get it. */
  | { t: 'drop_note'; site: string; at: number; text: string; droppedAt: number };

/** A site note the owner took out, and when. */
export type DroppedNote = SiteNote & { droppedAt: number };

export interface FileRecipeLibrary extends RecipeLibrary {
  get(id: RecipeId): Recipe | undefined;
  /** What forSite gives, at once: for the tool list of a worker that is starting. */
  recipesFor(site: string): Recipe[];
  /** Every version, retired and switched-off ones included, oldest first. With `name`: that recipe's. */
  versions(name?: string): Recipe[];
  /** False while the switch for all recipes is off. */
  allOn(): boolean;
  /** Every site note still in use, oldest first. */
  notes(): SiteNote[];
  /** Takes a note out, found by its site, time and text. False when no such note is in use. */
  dropNote(note: Pick<SiteNote, 'site' | 'at' | 'text'>): Promise<boolean>;
  /** The notes taken out, oldest first. */
  dropped(): DroppedNote[];
}

const sameNote = (a: Pick<SiteNote, 'site' | 'at' | 'text'>, b: Pick<SiteNote, 'site' | 'at' | 'text'>): boolean => a.site === b.site && a.at === b.at && a.text === b.text;

/** Kept in `file`, or in memory without one. A line that does not parse as a recipe is skipped and reported through `onBadLine`. */
export function openRecipeLibrary(opts: { file?: LogPlace<LibraryEntry>; now?: () => number; onBadLine?: (message: string) => void } = {}): FileRecipeLibrary {
  const now = opts.now ?? Date.now;
  const log = openLog<LibraryEntry>(opts.file);
  const recipes = new Map<RecipeId, Recipe>();
  let notes: SiteNote[] = [];
  const dropped: DroppedNote[] = [];
  let allOn = true;

  function apply(entry: LibraryEntry): void {
    if (entry.t === 'recipe') {
      const { id, version, score, createdAt, status, on, ...draft } = entry.recipe;
      const parsed = parseRecipeDraft(draft, entry.recipe.from);
      if (!parsed.ok) return opts.onBadLine?.(`${String(id)}: ${parsed.message}`);
      if (typeof id !== 'string' || !Number.isInteger(version) || !STATUSES.includes(status)) return opts.onBadLine?.(`${String(id)}: its id, version or status is not valid.`);
      return void recipes.set(id, { ...parsed.value, id, version, score: { uses: Number(score?.uses) || 0, passed: Number(score?.passed) || 0 }, createdAt, status, on: on === true });
    }
    if (entry.t === 'note') return void notes.push(entry.note);
    if (entry.t === 'drop_note') {
      const gone = notes.find((n) => sameNote(n, entry));
      if (!gone) return;
      notes = notes.filter((n) => n !== gone);
      return void dropped.push({ ...gone, droppedAt: entry.droppedAt });
    }
    if (entry.t === 'on' && entry.id === 'all') return void (allOn = entry.on);
    const recipe = recipes.get(entry.id as RecipeId);
    if (!recipe) return;
    if (entry.t === 'status') recipe.status = entry.status;
    else if (entry.t === 'on') recipe.on = entry.on;
    else recipe.score = { uses: recipe.score.uses + 1, passed: recipe.score.passed + (entry.passed ? 1 : 0) };
  }
  for (const entry of log.read()) apply(entry);

  const write = (entry: LibraryEntry): void => {
    log.append(entry);
    apply(entry);
  };
  const known = (id: RecipeId): Recipe => {
    const recipe = recipes.get(id);
    if (!recipe) throw new Error(`The recipe library has no version ${id}.`);
    return recipe;
  };
  const setStatus = (id: RecipeId, status: RecipeStatus): void => {
    const recipe = known(id);
    if (recipe.status === status) return;
    if (recipe.status === 'retired') throw new Error(`${id} is retired. A retired version stays retired: publish a new version.`);
    write({ t: 'status', id, status });
  };
  const recipesFor = (site: string): Recipe[] => {
    const newest = new Map<string, Recipe>();
    for (const recipe of recipes.values()) {
      if (!allOn || !recipe.on || recipe.status === 'retired' || recipe.scope.kind !== 'site' || siteKey(recipe.scope.host) !== siteKey(site)) continue;
      if ((newest.get(recipe.name)?.version ?? 0) < recipe.version) newest.set(recipe.name, recipe);
    }
    return structuredClone([...newest.values()]);
  };

  return {
    async forSite(site) {
      return { recipes: recipesFor(site), notes: structuredClone(notes.filter((note) => siteKey(note.site) === siteKey(site))) };
    },
    recipesFor,
    async publish(input) {
      // One site only for now: widening to every site, or a kind of site, waits for a pass on a second site.
      if (input.scope.kind !== 'site') throw new Error(`A recipe is for one site only for now; "${input.name}" has scope ${input.scope.kind}.`);
      const parsed = parseRecipeDraft(input, input.from);
      if (!parsed.ok) throw new Error(`Recipe "${String(input.name)}" is not valid: ${parsed.message}`);
      const number = 1 + Math.max(0, ...[...recipes.values()].filter((r) => r.name === input.name).map((r) => r.version));
      const recipe: Recipe = { ...parsed.value, status: input.status, on: input.on, id: `${input.name}@${number}` as RecipeId, version: number, score: { uses: 0, passed: 0 }, createdAt: now() };
      write({ t: 'recipe', recipe });
      return structuredClone(recipe);
    },
    async setStatus(id, status) {
      setStatus(id, status);
    },
    async retire(name) {
      for (const recipe of [...recipes.values()]) if (recipe.name === name) setStatus(recipe.id, 'retired');
    },
    async record(id, passed) {
      known(id);
      write({ t: 'score', id, passed });
    },
    async setOn(target, on) {
      if (target !== 'all') known(target.id);
      write({ t: 'on', id: target === 'all' ? 'all' : target.id, on });
    },
    async addNote(note) {
      write({ t: 'note', note: { ...note } });
    },
    get: (id) => structuredClone(recipes.get(id)),
    versions: (name) => structuredClone([...recipes.values()].filter((r) => name === undefined || r.name === name)),
    allOn: () => allOn,
    notes: () => structuredClone(notes),
    async dropNote(note) {
      if (!notes.some((n) => sameNote(n, note))) return false;
      write({ t: 'drop_note', site: note.site, at: note.at, text: note.text, droppedAt: now() });
      return true;
    },
    dropped: () => structuredClone(dropped),
  };
}
