// Anthropic model prices in USD per million tokens, read from
// https://platform.claude.com/docs/en/about-claude/pricing on 22 December 2026. Cache write is the
// 5-minute write. Standard (global) rates. Any other model gets a price only from MONITOR_PRICES or the
// owner's prices in Settings; a model with no price gets no cost, never a guess.

export interface ModelPricing {
  inputPerMTok: number | null;
  outputPerMTok: number | null;
  cacheReadPerMTok?: number | null;
  cacheWritePerMTok?: number | null;
}

export interface PriceEntry {
  pricing: ModelPricing;
  /** A request whose prompt (input + cache read + cache write) is over this pays `pricing` here. */
  longPrompt?: { overTokens: number; pricing: ModelPricing };
}

export type PriceTable = Readonly<Record<string, PriceEntry>>;

function p(input: number, cacheWrite: number, cacheRead: number, output: number): ModelPricing {
  return { inputPerMTok: input, outputPerMTok: output, cacheReadPerMTok: cacheRead, cacheWritePerMTok: cacheWrite };
}

/** Keyed by Claude API model id; a dated snapshot id (`<id>-YYYYMMDD`) uses its family's entry. */
export const ANTHROPIC_PRICES: PriceTable = {
  'claude-fable-5-2': { pricing: p(8, 10, 0.2, 40) },
  'claude-mythos-5-2': { pricing: p(8, 10, 0.2, 40) },
  'claude-fable-5-1': { pricing: p(10, 12.5, 0.25, 50) },
  'claude-mythos-5-1': { pricing: p(10, 12.5, 0.25, 50) },
  'claude-fable-5': { pricing: p(10, 12.5, 1, 50) },
  'claude-mythos-5': { pricing: p(10, 12.5, 1, 50) },
  'claude-opus-5-6': { pricing: p(4, 5, 0.2, 20) },
  'claude-opus-5-5': { pricing: p(4, 5, 0.2, 20) },
  'claude-opus-5': { pricing: p(5, 6.25, 0.5, 25) },
  'claude-opus-4-8': { pricing: p(5, 6.25, 0.5, 25) },
  'claude-opus-4-7': { pricing: p(5, 6.25, 0.5, 25) },
  'claude-opus-4-6': { pricing: p(5, 6.25, 0.5, 25) },
  'claude-opus-4-5': { pricing: p(5, 6.25, 0.5, 25) },
  'claude-opus-4-1': { pricing: p(15, 18.75, 1.5, 75) },
  'claude-opus-4': { pricing: p(15, 18.75, 1.5, 75) },
  'claude-sonnet-5-6': { pricing: p(2, 2.5, 0.1, 10) },
  'claude-sonnet-5-5': { pricing: p(2, 2.5, 0.1, 10) },
  'claude-sonnet-5': { pricing: p(2, 2.5, 0.2, 10) },
  'claude-sonnet-4-6': { pricing: p(3, 3.75, 0.3, 15) },
  'claude-sonnet-4-5': { pricing: p(3, 3.75, 0.3, 15) },
  'claude-sonnet-4': { pricing: p(3, 3.75, 0.3, 15) },
  'claude-haiku-5-5': {
    pricing: p(0.1, 0.125, 0.01, 0.5),
    longPrompt: { overTokens: 100_000, pricing: p(0.5, 0.625, 0.05, 2.5) },
  },
  'claude-haiku-4-5': { pricing: p(1, 1.25, 0.1, 5) },
};
