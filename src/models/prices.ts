// The price a Model carries, in USD per million tokens. Claude prices come from the monitor's table
// (src/monitor/prices.ts). OpenAI prices are the standard tier, short context, read on 2026-12-21 from
//   https://platform.openai.com/docs/pricing.md
// A request over a provider's long-context threshold (GPT-5.5 over 272K, Claude Haiku 5.5 over 100K) is
// billed higher than a Model's one price says.
import type { PriceEntry, PriceTable } from '../monitor/prices.ts';
import { priceFor } from '../monitor/pricing.ts';
import type { Price } from './items.ts';

const OPENAI_PRICES: Readonly<Record<string, Price>> = {
  'gpt-6.3-astra': { input: 8, output: 40, cached: 0.4 },
  'gpt-6.2-sol': { input: 2, output: 10, cached: 0.1 },
  'gpt-6.1-terra': { input: 1, output: 5, cached: 0.05 },
  'gpt-6-luna': { input: 0.1, output: 0.5, cached: 0.01 },
  'gpt-5.6-sol': { input: 5, output: 30, cached: 0.5 },
  'gpt-5.5': { input: 5, output: 30, cached: 0.5 },
  'gpt-5.4': { input: 2.5, output: 15, cached: 0.25 },
  'gpt-5.4-mini': { input: 0.75, output: 4.5, cached: 0.075 },
};

/** The OpenAI list prices in the monitor's shape, so CATScan can cost the calls of a model priced here. */
export const OPENAI_PRICE_TABLE: PriceTable = Object.fromEntries(
  Object.entries(OPENAI_PRICES).map(([model, price]) => [model, { pricing: { inputPerMTok: price.input, outputPerMTok: price.output, cacheReadPerMTok: price.cached ?? null } }]),
);

/** A monitor price entry as a Model's price; none when its input or output price is not set. */
export function priceOf(entry: PriceEntry | null | undefined): Price | undefined {
  const p = entry?.pricing;
  if (!p || p.inputPerMTok === null || p.outputPerMTok === null) return undefined;
  return {
    input: p.inputPerMTok,
    output: p.outputPerMTok,
    ...(typeof p.cacheReadPerMTok === 'number' ? { cached: p.cacheReadPerMTok } : {}),
    ...(typeof p.cacheWritePerMTok === 'number' ? { written: p.cacheWritePerMTok } : {}),
  };
}

/** The list price of a model this file knows, Claude or OpenAI. */
export function knownPrice(model: string): Price | undefined {
  return priceOf(priceFor(model)) ?? OPENAI_PRICES[model];
}

/** Where a Model reads its price at each call: the one given, or the list price of a known model. An unknown model needs a price, so cost is never silently zero. */
export function livePrice(model: string, given?: Price | (() => Price)): () => Price {
  if (typeof given === 'function') return given;
  const price = given ?? knownPrice(model);
  if (!price) throw new Error(`No list price is known for model "${model}". Pass its price (USD per million tokens) when creating the model.`);
  return () => price;
}
