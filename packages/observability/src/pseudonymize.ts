import { createHmac, randomBytes } from "node:crypto";

export type Pseudonymizer = (id: string) => string;

/**
 * Keyed pseudonym for identifiers in logs and traces: HMAC-SHA256, truncated to 16 hex chars.
 * The same key always gives the same pseudonym, so events can be correlated without the raw id.
 */
export function pseudonymize(id: string, key: string): string {
  if (!key.trim()) throw new Error("A pseudonym key is required");
  return createHmac("sha256", key).update(id, "utf8").digest("hex").slice(0, 16);
}

/**
 * Builds a pseudonymizer from `LOG_PSEUDONYM_KEY`. Without a key (development) it uses a random
 * per-process key, so pseudonyms are not stable across restarts.
 */
export function createPseudonymizer(key: string | undefined): {
  pseudonymize: Pseudonymizer;
  stable: boolean;
} {
  if (process.env.NODE_ENV === "production" && (!key || key.trim().length < 32)) {
    throw new Error("LOG_PSEUDONYM_KEY must be at least 32 characters in production");
  }
  const effective = key ?? randomBytes(32).toString("hex");
  return { pseudonymize: (id) => pseudonymize(id, effective), stable: key !== undefined };
}
