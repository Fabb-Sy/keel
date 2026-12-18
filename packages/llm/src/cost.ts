import type { Price } from "./config.js";

/**
 * Cost in micro-USD. Prices are USD per million tokens, so tokens x price is already micro-USD.
 * Free tiers have price 0, which still records tokens.
 */
export function costMicros(
  price: Price | undefined,
  usage: { inputTokens: number; outputTokens: number },
): number {
  if (!price) return 0;
  return Math.round(
    usage.inputTokens * price.inputUsdPerMillion + usage.outputTokens * price.outputUsdPerMillion,
  );
}

/** Rough worst-case token estimate for budget reservation (about 3 characters per token, rounded up). */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3);
}
