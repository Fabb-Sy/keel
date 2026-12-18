import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { Clock } from "@keel/core";
import { tokenize } from "../src/ranking.js";
import type { Embedder } from "../src/types.js";

export const FIXTURE_KB = fileURLToPath(new URL("./fixtures/kb", import.meta.url));

/** 2026-12-17 10:00 in Jakarta. */
export const fixedClock: Clock = { now: () => new Date("2026-12-17T03:00:00Z") };

export interface FakeEmbedder extends Embedder {
  calls: string[][];
  embeddedTexts(): string[];
  fail: boolean;
}

/**
 * Deterministic bag-of-words embedder: each token is hashed into one of `dimensions` buckets, so
 * texts that share words have similar vectors. No network.
 */
export function createFakeEmbedder(
  options: { model?: string; dimensions?: number } = {},
): FakeEmbedder {
  const dimensions = options.dimensions ?? 64;
  const embedder: FakeEmbedder = {
    model: options.model ?? "fake-embedding-v1",
    dimensions,
    calls: [],
    fail: false,
    embeddedTexts: () => embedder.calls.flat(),
    async embed(texts) {
      if (embedder.fail) throw new Error("embedding quota exhausted");
      embedder.calls.push([...texts]);
      return texts.map((text) => {
        const vector = new Array<number>(dimensions).fill(0);
        for (const token of tokenize(text)) {
          const bucket = createHash("sha1").update(token).digest().readUInt32BE(0) % dimensions;
          vector[bucket] = (vector[bucket] ?? 0) + 1;
        }
        vector[0] = (vector[0] ?? 0) + 0.01;
        return vector;
      });
    },
  };
  return embedder;
}
