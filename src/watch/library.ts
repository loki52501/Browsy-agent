// The tool library: learned tools and site notes for the next agent on a site. Kept as an
// append-only log, so a published version is never rewritten: a change to a tool is a new version,
// and what does change over a version's life (status, score, its switch) is a later line.
import type { SiteNote, ToolLibrary, ToolScope, ToolStatus, ToolVersion, ToolVersionId } from '../contracts.ts';
import { openLog } from './jsonl.ts';

type Entry =
  | { t: 'version'; version: ToolVersion }
  | { t: 'status'; id: ToolVersionId; status: ToolStatus }
  | { t: 'score'; id: ToolVersionId; passed: boolean }
  | { t: 'on'; id: ToolVersionId | 'all'; on: boolean }
  | { t: 'note'; note: SiteNote };

export interface FileToolLibrary extends ToolLibrary {
  get(id: ToolVersionId): ToolVersion | undefined;
  /** Every version, retired and switched-off ones included, oldest first. With `name`: that tool's. */
  versions(name?: string): ToolVersion[];
  /** False while the switch for all learned tools is off. */
  allOn(): boolean;
  /** Every site note, oldest first. */
  notes(): SiteNote[];
}

/** A name every model provider accepts as a function name. */
const TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/;

/** `www.Example.com` and `example.com` are one site. */
export const siteKey = (host: string): string => host.trim().toLowerCase().replace(/^www\./, '');

function inScope(scope: ToolScope, site: string, siteKind?: string): boolean {
  if (scope.kind === 'everywhere') return true;
  if (scope.kind === 'site') return siteKey(scope.host) === siteKey(site);
  return siteKind !== undefined && scope.siteKind === siteKind;
}

/** Kept in `file`, or in memory without one. */
export function openToolLibrary(opts: { file?: string; now?: () => number } = {}): FileToolLibrary {
  const now = opts.now ?? Date.now;
  const log = openLog<Entry>(opts.file);
  const versions = new Map<ToolVersionId, ToolVersion>();
  const notes: SiteNote[] = [];
  let allOn = true;

  function apply(entry: Entry): void {
    if (entry.t === 'version') return void versions.set(entry.version.id, structuredClone(entry.version));
    if (entry.t === 'note') return void notes.push(entry.note);
    if (entry.t === 'on' && entry.id === 'all') return void (allOn = entry.on);
    const version = versions.get(entry.id as ToolVersionId);
    if (!version) return;
    if (entry.t === 'status') version.status = entry.status;
    else if (entry.t === 'on') version.on = entry.on;
    else version.score = { uses: version.score.uses + 1, passed: version.score.passed + (entry.passed ? 1 : 0) };
  }
  for (const entry of log.read()) apply(entry);

  const write = (entry: Entry): void => {
    log.append(entry);
    apply(entry);
  };
  const known = (id: ToolVersionId): ToolVersion => {
    const version = versions.get(id);
    if (!version) throw new Error(`The tool library has no version ${id}.`);
    return version;
  };
  const setStatus = (id: ToolVersionId, status: ToolStatus): void => {
    const version = known(id);
    if (version.status === status) return;
    if (version.status === 'retired') throw new Error(`${id} is retired. A retired version stays retired: publish a new version.`);
    write({ t: 'status', id, status });
  };

  return {
    async forSite(site, siteKind) {
      const newest = new Map<string, ToolVersion>();
      for (const version of versions.values()) {
        if (!allOn || !version.on || version.status === 'retired' || !inScope(version.scope, site, siteKind)) continue;
        if ((newest.get(version.name)?.version ?? 0) < version.version) newest.set(version.name, version);
      }
      return { tools: structuredClone([...newest.values()]), notes: structuredClone(notes.filter((note) => siteKey(note.site) === siteKey(site))) };
    },
    async publish(input) {
      if (!TOOL_NAME.test(input.name)) throw new Error(`"${input.name}" is not a tool name: lower-case letters, digits and underscores, starting with a letter.`);
      const number = 1 + Math.max(0, ...[...versions.values()].filter((v) => v.name === input.name).map((v) => v.version));
      const version: ToolVersion = { ...structuredClone(input), id: `${input.name}@${number}` as ToolVersionId, version: number, score: { uses: 0, passed: 0 }, createdAt: now() };
      write({ t: 'version', version });
      return structuredClone(version);
    },
    async setStatus(id, status) {
      setStatus(id, status);
    },
    async retire(name) {
      for (const version of [...versions.values()]) if (version.name === name) setStatus(version.id, 'retired');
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
    get: (id) => structuredClone(versions.get(id)),
    versions: (name) => structuredClone([...versions.values()].filter((v) => name === undefined || v.name === name)),
    allOn: () => allOn,
    notes: () => structuredClone(notes),
  };
}
