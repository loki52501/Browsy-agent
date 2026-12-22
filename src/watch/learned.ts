// The tool library as agents get it: every version that is on, loaded once, in a registry beside the
// core tools. `refresh` reloads after the library changes; `registry` is what one request's crew uses,
// and the crew picks a worker's tools for the sites its task names.
import type { Tool, ToolRegistry, ToolVersionId } from '../contracts.ts';
import { createRegistry } from '../tools/registry.ts';
import { siteKey, type FileToolLibrary } from './library.ts';
import { loadTool } from './toolTest.ts';

export interface LearnedTools {
  /** The core tools and the learned tools loaded at the last refresh. */
  registry(): ToolRegistry;
  /** What the site notes say about `site`, oldest first. */
  notes(site: string): string[];
  /** Loads what the library now holds. Resolves with a line for each version that would not load. */
  refresh(): Promise<string[]>;
}

export function learnedTools(deps: { library: FileToolLibrary; core: Tool[]; kindOf?: (host: string) => string | undefined; loadCode?: boolean }): LearnedTools {
  const { library } = deps;
  const loaded = new Map<ToolVersionId, Tool>();
  let current: Tool[] = [];

  /** Each use counts toward the version's score: a result that is not an error passes. */
  const scored = (id: ToolVersionId, tool: Tool): Tool => ({
    ...tool,
    async run(args, ctx) {
      const result = await tool.run(args, ctx);
      await library.record(id, result.kind !== 'error').catch(() => undefined);
      return result;
    },
  });

  return {
    registry: () => createRegistry([...deps.core, ...current], { kindOf: deps.kindOf }),
    notes: (site) => library.notes().filter((note) => siteKey(note.site) === siteKey(site)).map((note) => note.text),
    async refresh() {
      if (deps.loadCode === false) return [];
      // forSite applies the library's rules (on, not retired, newest version); asking it for each site a version names covers them all.
      const sites = new Set([''].concat(library.versions().flatMap((v) => (v.scope.kind === 'site' ? [v.scope.host] : []))));
      const usable = new Map((await Promise.all([...sites].map((site) => library.forSite(site)))).flatMap((found) => found.tools.map((v) => [v.id, v] as const)));
      const failed: string[] = [];
      const next: Tool[] = [];
      for (const version of usable.values()) {
        try {
          let tool = loaded.get(version.id);
          if (!tool) loaded.set(version.id, (tool = scored(version.id, await loadTool(version))));
          next.push(tool);
        } catch (err) {
          failed.push(err instanceof Error ? err.message : String(err));
        }
      }
      current = next;
      return failed;
    },
  };
}
