/** Money tokens in public answers and proactive messages. */
const MULTIPLIERS: Record<string, number> = {
  juta: 1_000_000,
  jt: 1_000_000,
  million: 1_000_000,
  ribu: 1_000,
  rb: 1_000,
  k: 1_000,
  thousand: 1_000,
};

// Consume the entire number before validating it. A valid prefix of an invalid amount
// (e.g. Rp750.0001) must never pass as the cited price.
const NUMBER =
  /(?:(rp\.?|idr)\s*)?(\d+(?:[.,]\d+)*)(?:\s*(juta|jt|million|ribu|rb|k|thousand|rupiah|idr)\b)?/giu;

function scan(text: string) {
  const amounts = new Set<number>();
  let invalid = false;
  const rest = text
    .normalize("NFKC")
    .replace(/\p{Cf}/gu, "")
    .replace(
      NUMBER,
      (token, prefix: string | undefined, digits: string, suffix: string | undefined) => {
        const grouped = /^\d{1,3}([.,])\d{3}(?:\1\d{3})*$/.test(digits);
        if (!prefix && !suffix && !grouped && digits.length < 5) return token;
        const multiplier = MULTIPLIERS[suffix?.toLowerCase() ?? ""] ?? 1;
        const raw = grouped ? digits.replace(/[.,]/g, "") : digits.replace(",", ".");
        const value = Number(raw) * multiplier;
        if (!Number.isSafeInteger(value) || (multiplier === 1 && raw.includes("."))) invalid = true;
        else amounts.add(value);
        return "#";
      },
    );
  // Short, unmarked figures next to a price label and space-separated thousands
  // are ambiguous. Never interpret them as a session count or a year.
  if (
    /\b(?:harga(?:nya)?|biaya(?:nya)?|tarif|price|fee|costs?)\s*(?:is|hanya|cuma|sebesar|only|:|=)?\s*\d|\b\d{1,3}\s+\d{3}\b/iu.test(
      rest,
    )
  )
    invalid = true;
  // Unknown formats and spelled-out prices should go to a human instead of bypassing checks.
  if (
    /\p{Sc}|\b(?:rp|idr|usd|rupiah|ribu|juta|million|thousand|dollars?|seribu|sejuta)\b/iu.test(
      rest,
    )
  )
    invalid = true;
  return { amounts: [...amounts].sort((a, b) => a - b), invalid };
}

export function extractPrices(text: string): number[] {
  return scan(text).amounts;
}

export function unverifiedPrices(draft: string, evidence: readonly string[]): number[] {
  const allowed = new Set(evidence.flatMap(extractPrices));
  return extractPrices(draft).filter((value) => !allowed.has(value));
}

/** Also fail closed on unsupported forms that have no reliable numeric representation. */
export function pricesGrounded(draft: string, evidence: readonly string[]): boolean {
  const { amounts, invalid } = scan(draft);
  if (invalid) return false;
  if (
    /\b(?:gratis|free)\b/i.test(draft) &&
    !evidence.some((line) => /\b(?:gratis|free)\b/i.test(line))
  )
    return false;
  const allowed = new Set(evidence.flatMap(extractPrices));
  return amounts.every((amount) => allowed.has(amount));
}
