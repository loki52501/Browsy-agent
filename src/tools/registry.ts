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
 * The one table of tools, keyed by name. A learned tool can be replaced by its next version; a core
 * tool cannot be replaced at all, so a learned tool never takes the place of click or type.
 * `kindOf` says what kind of site a host is ('flights'), for tools scoped to a kind of site.
 */
export function createRegistry(tools: Tool[] = [], opts: { kindOf?: (host: string) => string | undefined } = {}): ToolRegistry {
  const byName = new Map<string, Tool>();
  const registry: ToolRegistry = {
    add(tool) {
      const held = byName.get(tool.name);
      if (held && !(held.family === 'learned' && tool.family === 'learned')) {
        throw new Error(`A ${held.family} tool named "${tool.name}" is already registered.`);
      }
      byName.set(tool.name, tool);
    },
    get: (name) => byName.get(name),
    forLevel(level: Level, site?: string) {
      const host = site ? hostOf(site) : undefined;
      const kind = host ? opts.kindOf?.(host) : undefined;
      return [...byName.values()].filter((tool) => {
        if (!tool.levels.includes(level)) return false;
        if (tool.scope.kind === 'everywhere') return true;
        if (tool.scope.kind === 'site') return host !== undefined && hostOf(tool.scope.host) === host;
        return kind !== undefined && tool.scope.siteKind === kind;
      });
    },
  };
  for (const tool of tools) registry.add(tool);
  return registry;
}
