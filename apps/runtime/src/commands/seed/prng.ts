import { createHash } from "node:crypto";

/** A seeded pseudo-random number generator. Same seed, same sequence, on every platform. */
export interface Rng {
  /** Uniform float in [0, 1). */
  next(): number;
  /** Uniform integer in [min, max], both inclusive. */
  int(min: number, max: number): number;
  /** True with probability `p`. */
  chance(p: number): boolean;
  pick<T>(items: readonly T[]): T;
  /** Picks a key by weight. Weights need not sum to 1. */
  weighted<K extends string>(weights: Readonly<Record<K, number>>): K;
  /** Returns a shuffled copy (Fisher-Yates). */
  shuffle<T>(items: readonly T[]): T[];
}

/**
 * sfc32 seeded through SHA-256, so any string or number gives a well-mixed state. Each concern
 * (names, ages, attendance) uses its own stream (`createRng(\`${seed}:names\`)`), so changing one
 * part of the generator does not reshuffle the others.
 */
export function createRng(seed: string | number): Rng {
  const digest = createHash("sha256").update(String(seed)).digest();
  let a = digest.readUInt32LE(0);
  let b = digest.readUInt32LE(4);
  let c = digest.readUInt32LE(8);
  let d = digest.readUInt32LE(12);

  const next = (): number => {
    a >>>= 0;
    b >>>= 0;
    c >>>= 0;
    d >>>= 0;
    let t = (a + b) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = (c << 21) | (c >>> 11);
    d = (d + 1) | 0;
    t = (t + d) | 0;
    c = (c + t) | 0;
    return (t >>> 0) / 4294967296;
  };
  // Discard the first outputs: sfc32 mixes its state during the first few rounds.
  for (let i = 0; i < 12; i++) next();

  const int = (min: number, max: number): number => min + Math.floor(next() * (max - min + 1));

  return {
    next,
    int,
    chance: (p) => next() < p,
    pick<T>(items: readonly T[]): T {
      if (items.length === 0) throw new Error("cannot pick from an empty list");
      return items[int(0, items.length - 1)] as T;
    },
    weighted<K extends string>(weights: Readonly<Record<K, number>>): K {
      const entries = Object.entries(weights) as Array<[K, number]>;
      const total = entries.reduce((sum, [, weight]) => sum + weight, 0);
      let roll = next() * total;
      for (const [key, weight] of entries) {
        roll -= weight;
        if (roll < 0) return key;
      }
      const last = entries.at(-1);
      if (!last) throw new Error("cannot pick from empty weights");
      return last[0];
    },
    shuffle<T>(items: readonly T[]): T[] {
      const copy = [...items];
      for (let i = copy.length - 1; i > 0; i--) {
        const j = int(0, i);
        [copy[i], copy[j]] = [copy[j] as T, copy[i] as T];
      }
      return copy;
    },
  };
}

/** Fixed namespace so every Keel seed id is reproducible (UUID v5 style, RFC 9562 section 5.5). */
const SEED_NAMESPACE = "keel-demo-academy-seed-v1";

/**
 * Deterministic UUID from a stable key such as `student:demo-stu-0001`. Re-running the seed
 * produces the same primary keys, which is what makes the upserts idempotent.
 */
export function seedUuid(key: string): string {
  const hash = createHash("sha1").update(`${SEED_NAMESPACE}\u0000${key}`).digest();
  hash[6] = ((hash[6] ?? 0) & 0x0f) | 0x50;
  hash[8] = ((hash[8] ?? 0) & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Stable value in [0, 1) for a key; used for hash-based experiment assignment. */
export function stableUnit(key: string): number {
  return createHash("sha256").update(key).digest().readUInt32BE(0) / 4294967296;
}

/**
 * Splits `total` into integer counts proportional to `shares` (largest remainder method), so a
 * 0.14 share of 300 is exactly 42 rows rather than "about 42".
 */
export function allocate<K extends string>(
  total: number,
  shares: Readonly<Record<K, number>>,
): Record<K, number> {
  const entries = Object.entries(shares) as Array<[K, number]>;
  const sum = entries.reduce((acc, [, share]) => acc + share, 0);
  const raw = entries.map(([key, share]) => ({ key, exact: (total * share) / sum }));
  const counts = Object.fromEntries(
    raw.map(({ key, exact }) => [key, Math.floor(exact)]),
  ) as Record<K, number>;
  let remaining = total - raw.reduce((acc, { exact }) => acc + Math.floor(exact), 0);
  const byRemainder = [...raw].sort(
    (x, y) => y.exact - Math.floor(y.exact) - (x.exact - Math.floor(x.exact)),
  );
  for (const { key } of byRemainder) {
    if (remaining <= 0) break;
    counts[key] += 1;
    remaining -= 1;
  }
  return counts;
}
