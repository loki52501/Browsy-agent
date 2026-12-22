import type { Level, Tool, ToolRegistry } from '../contracts.ts';

/** A site as the registry compares it: the host without "www.", from an address or a bare host. */
export function hostOf(site: string): string {
  const text = site.trim().toLowerCase();
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//.test(text) ? text : `https://${text}`).hostname.replace(/^www\./, '');
  } catch {
    return text.replace(/^www\./, '');
  }
}

/**
 * The one table of tools, keyed by name. A tool is never replaced: a second tool of a name is
 * refused, so nothing takes the place of click or type. `recipeTool` makes use_recipe for the sites
 * a worker is on, listing their recipes; it is offered to workers only, and never registered.
 * `kindOf` says what kind of site a host is ('flights'), for tools scoped to a kind of site.
 */
export function createRegistry(tools: Tool[] = [], opts: { kindOf?: (host: string) => string | undefined; recipeTool?: (sites: string[]) => Tool | undefined } = {}): ToolRegistry {
  const byName = new Map<string, Tool>();
  const registry: ToolRegistry = {
    add(tool) {
      const held = byName.get(tool.name);
      if (held) throw new Error(`A ${held.family} tool named "${tool.name}" is already registered.`);
      byName.set(tool.name, tool);
    },
    get: (name) => byName.get(name),
    forLevel(level: Level, site?: string | string[]) {
      const hosts = (typeof site === 'string' ? [site] : (site ?? [])).map(hostOf);
      const kinds = hosts.map((host) => opts.kindOf?.(host)).filter((kind) => kind !== undefined);
      const found = [...byName.values()].filter((tool) => {
        if (!tool.levels.includes(level)) return false;
        if (tool.scope.kind === 'everywhere') return true;
        if (tool.scope.kind === 'site') return hosts.includes(hostOf(tool.scope.host));
        return kinds.includes(tool.scope.siteKind);
      });
      const recipes = level === 'worker' && hosts.length > 0 ? opts.recipeTool?.(hosts) : undefined;
      if (recipes && !byName.has(recipes.name)) found.push(recipes);
      return found;
    },
  };
  for (const tool of tools) registry.add(tool);
  return registry;
}
