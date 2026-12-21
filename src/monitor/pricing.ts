import type { SpanTokens } from './model.ts';
import { ANTHROPIC_PRICES, type PriceEntry, type PriceTable } from './prices.ts';

const DATED = /^(.*)-\d{8}$/;

/** The price entry for a model id: exact, or a dated snapshot of a priced id. */
function lookup(model: string, table: PriceTable): PriceEntry | null {
  const exact = table[model];
  if (exact) return exact;
  const dated = DATED.exec(model);
  return dated?.[1] ? (table[dated[1]] ?? null) : null;
}

/** An `endpoint:model` entry wins over a bare `model` entry, so one id served by two endpoints can cost differently. */
export function priceFor(model: string, table: PriceTable = ANTHROPIC_PRICES, endpoint?: string | null): PriceEntry | null {
  return (endpoint ? lookup(`${endpoint}:${model}`, table) : null) ?? lookup(model, table);
}

/** USD for one call; null when the model has no price (shown without cost, listed as missing). */
export function costUsd(model: string, tokens: SpanTokens, table: PriceTable = ANTHROPIC_PRICES, endpoint?: string | null): number | null {
  const entry = priceFor(model, table, endpoint);
  if (!entry) return null;
  const prompt = tokens.input + tokens.cacheRead + tokens.cacheWrite;
  const pr = entry.longPrompt && prompt > entry.longPrompt.overTokens ? entry.longPrompt.pricing : entry.pricing;
  if (pr.inputPerMTok === null || pr.outputPerMTok === null) return null;
  return (
    (tokens.input * pr.inputPerMTok +
      tokens.output * pr.outputPerMTok +
      tokens.cacheRead * (pr.cacheReadPerMTok ?? pr.inputPerMTok) +
      tokens.cacheWrite * (pr.cacheWritePerMTok ?? pr.inputPerMTok)) /
    1_000_000
  );
}

/**
 * MONITOR_PRICES: JSON of USD per million tokens, keyed by model id or `endpoint:model`, for example
 * {"gpt-5.5": {"input": 1.25, "output": 10, "cacheRead": 0.125}}. Added to the built-in Anthropic
 * table; an entry here replaces a built-in one. Throws on anything it cannot read, at start.
 */
export function pricesFromConfig(raw: string | undefined): PriceTable {
  if (!raw?.trim()) return ANTHROPIC_PRICES;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('MONITOR_PRICES is not valid JSON.');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('MONITOR_PRICES must be a JSON object keyed by model id.');
  const table: Record<string, PriceEntry> = { ...ANTHROPIC_PRICES };
  for (const [model, value] of Object.entries(parsed)) {
    const v = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>;
    const num = (key: string): number | null => (typeof v[key] === 'number' && Number.isFinite(v[key]) && (v[key] as number) >= 0 ? (v[key] as number) : null);
    const input = num('input');
    const output = num('output');
    if (input === null || output === null) throw new Error(`MONITOR_PRICES "${model}" needs numbers "input" and "output" (USD per million tokens).`);
    table[model] = { pricing: { inputPerMTok: input, outputPerMTok: output, cacheReadPerMTok: num('cacheRead'), cacheWritePerMTok: num('cacheWrite') } };
  }
  return table;
}
