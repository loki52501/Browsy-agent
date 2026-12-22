// The owner's model prices, set on the Settings screen: USD per million tokens for input, output, a cache
// read and a cache write. Each one overrides the built-in price of that model id (or prices a model the
// table lacks), for the model's own usage and for CATScan's span cost, from the next call. Prices are not
// secret, so the file is a plain JSON object keyed by model id, the same shape MONITOR_PRICES takes.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { PriceEntry, PriceTable } from '../monitor/prices.ts';

/** USD per million tokens. A cache price left out is costed as input. */
export interface OwnerPrice {
  input: number;
  output: number;
  cacheRead: number | null;
  cacheWrite: number | null;
}

export interface PriceRow {
  model: string;
  /** The built-in (or MONITOR_PRICES) price, if the table has one. */
  builtIn: OwnerPrice | null;
  /** The owner's price, which wins when set. */
  owner: OwnerPrice | null;
}

export interface PriceBook {
  /** Every model of the built-in table and every one the owner priced, by id. */
  rows(): PriceRow[];
  /** Sets the owner's price of a model, or with null goes back to the built-in one. Written to the file at once. */
  set(model: string, price: OwnerPrice | null): void;
  /** The built-in table with the owner's prices over it. A new object after each change. */
  table(): PriceTable;
}

const entryOf = (p: OwnerPrice): PriceEntry => ({ pricing: { inputPerMTok: p.input, outputPerMTok: p.output, cacheReadPerMTok: p.cacheRead, cacheWritePerMTok: p.cacheWrite } });

function ownerPriceOf(entry: PriceEntry): OwnerPrice | null {
  const { inputPerMTok, outputPerMTok, cacheReadPerMTok, cacheWritePerMTok } = entry.pricing;
  if (inputPerMTok === null || outputPerMTok === null) return null;
  return { input: inputPerMTok, output: outputPerMTok, cacheRead: cacheReadPerMTok ?? null, cacheWrite: cacheWritePerMTok ?? null };
}

/** An owner's price from untrusted JSON, or why it is not one. */
export function parseOwnerPrice(value: unknown): OwnerPrice | string {
  if (typeof value !== 'object' || value === null) return 'A price is an object of numbers {"input", "output", "cacheRead"?, "cacheWrite"?}.';
  const v = value as Record<string, unknown>;
  const num = (key: string): number | null | 'bad' => {
    const x = v[key];
    if (x === undefined || x === null || x === '') return null;
    return typeof x === 'number' && Number.isFinite(x) && x >= 0 ? x : 'bad';
  };
  const [input, output, cacheRead, cacheWrite] = [num('input'), num('output'), num('cacheRead'), num('cacheWrite')];
  if (input === null || input === 'bad' || output === null || output === 'bad') return 'Input and output need a price: a number of dollars per million tokens, 0 or more.';
  if (cacheRead === 'bad' || cacheWrite === 'bad') return 'A cache price is a number of dollars per million tokens, 0 or more, or empty.';
  return { input, output, cacheRead, cacheWrite };
}

export function openPriceBook(opts: { file: string; base: PriceTable }): PriceBook {
  const owned = new Map<string, OwnerPrice>(existsSync(opts.file) ? readFile(opts.file) : []);
  const build = (): PriceTable => ({ ...opts.base, ...Object.fromEntries([...owned].map(([model, price]) => [model, entryOf(price)])) });
  let table = build();
  return {
    rows: () =>
      [...new Set([...Object.keys(opts.base), ...owned.keys()])].map((model) => {
        const base = opts.base[model];
        return { model, builtIn: base ? ownerPriceOf(base) : null, owner: owned.get(model) ?? null };
      }),
    set(model, price) {
      if (price) owned.set(model, price);
      else owned.delete(model);
      mkdirSync(dirname(opts.file), { recursive: true });
      const tmp = `${opts.file}.tmp`;
      writeFileSync(tmp, JSON.stringify(Object.fromEntries(owned), null, 2));
      renameSync(tmp, opts.file);
      table = build();
    },
    table: () => table,
  };
}

function readFile(file: string): Array<[string, OwnerPrice]> {
  const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error(`${file} must be a JSON object of prices keyed by model id.`);
  return Object.entries(parsed).map(([model, value]) => {
    const price = parseOwnerPrice(value);
    if (typeof price === 'string') throw new Error(`${file}, "${model}": ${price}`);
    return [model, price];
  });
}
