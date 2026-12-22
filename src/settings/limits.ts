// How much runs at once, set on the Settings screen: tasks (from the next start) and Notte browsers
// across all tasks (live). Not secret, so the file is plain JSON, beside the models file like prices.json.
// Env values are the defaults: BROWSY_TASKS_AT_ONCE (3) and BROWSY_BROWSERS_AT_ONCE (6).
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface Limits {
  tasksAtOnce: number;
  browsersAtOnce: number;
  /** Notte's residential proxies for new browsers: on or off from the Settings screen (BROWSY_NOTTE_PROXIES=on is the default). */
  notteProxies: boolean;
}

export interface LimitBook {
  /** The limits as saved now. */
  current(): Limits;
  /** The limits this process started with: tasks at once applies from the next start. */
  readonly started: Limits;
  /** Saves the parts given, written to the file at once. */
  set(next: Partial<Limits>): Limits;
}

const MAX = 100;

/** A limit from untrusted input: a whole number from 1 to 100, or why it is not one. */
export function parseLimit(value: unknown): number | string {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= MAX ? n : `A limit is a whole number from 1 to ${MAX}.`;
}

function fromEnv(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value.trim() === '') return fallback;
  const n = parseLimit(value);
  if (typeof n === 'string') throw new Error(`${name}: ${n}`);
  return n;
}

export function openLimitBook(opts: { file: string; env: Record<string, string | undefined> }): LimitBook {
  const defaults: Limits = {
    tasksAtOnce: fromEnv(opts.env.BROWSY_TASKS_AT_ONCE, 3, 'BROWSY_TASKS_AT_ONCE'),
    browsersAtOnce: fromEnv(opts.env.BROWSY_BROWSERS_AT_ONCE, 6, 'BROWSY_BROWSERS_AT_ONCE'),
    notteProxies: opts.env.BROWSY_NOTTE_PROXIES === 'on',
  };
  let saved: Partial<Limits> = existsSync(opts.file) ? readFile(opts.file) : {};
  const current = (): Limits => ({ ...defaults, ...saved });
  return {
    current,
    started: current(),
    set(next) {
      saved = { ...saved, ...next };
      mkdirSync(dirname(opts.file), { recursive: true });
      const tmp = `${opts.file}.tmp`;
      writeFileSync(tmp, JSON.stringify(saved, null, 2));
      renameSync(tmp, opts.file);
      return current();
    },
  };
}

function readFile(file: string): Partial<Limits> {
  const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error(`${file} must be a JSON object {"tasksAtOnce"?, "browsersAtOnce"?}.`);
  const out: Partial<Limits> = {};
  for (const key of ['tasksAtOnce', 'browsersAtOnce'] as const) {
    const value = (parsed as Record<string, unknown>)[key];
    if (value === undefined) continue;
    const n = parseLimit(value);
    if (typeof n === 'string') throw new Error(`${file}, "${key}": ${n}`);
    out[key] = n;
  }
  const proxies = (parsed as Record<string, unknown>).notteProxies;
  if (typeof proxies === 'boolean') out.notteProxies = proxies;
  return out;
}
