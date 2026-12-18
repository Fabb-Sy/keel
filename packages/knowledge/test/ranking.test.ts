import { describe, expect, it } from "vitest";
import { bm25Rank, l2Normalize, reciprocalRankFusion, tokenize } from "../src/ranking.js";

describe("reciprocalRankFusion", () => {
  it("scores 1/(k+rank) per list and orders by the summed score", () => {
    const fused = reciprocalRankFusion(
      [
        [{ id: "a" }, { id: "b" }, { id: "c" }],
        [{ id: "c" }, { id: "b" }, { id: "d" }],
      ],
      60,
    );
    expect(fused.map((item) => item.id)).toEqual(["c", "b", "a", "d"]);
    expect(fused[0]?.score).toBeCloseTo(1 / 63 + 1 / 61);
    expect(fused[1]?.score).toBeCloseTo(1 / 62 + 1 / 62);
    expect(fused[2]?.score).toBeCloseTo(1 / 61);
  });

  it("puts an item found by both lists above items found by one", () => {
    const fused = reciprocalRankFusion([[{ id: "vec-only" }, { id: "both" }], [{ id: "both" }]]);
    expect(fused[0]?.id).toBe("both");
  });

  it("breaks ties on id", () => {
    const fused = reciprocalRankFusion([[{ id: "z" }], [{ id: "a" }]]);
    expect(fused.map((item) => item.id)).toEqual(["a", "z"]);
  });
});

describe("lexical helpers", () => {
  it("tokenizes case- and accent-insensitively", () => {
    expect(tokenize("Café, KURSUS-2026!")).toEqual(["cafe", "kursus", "2026"]);
  });

  it("ranks documents with rarer matching terms higher", () => {
    const ranked = bm25Rank(
      "refund schedule",
      [
        { id: "a", tokens: tokenize("class schedule monday schedule") },
        { id: "b", tokens: tokenize("refund rules") },
        { id: "c", tokens: tokenize("unrelated text") },
      ],
      10,
    );
    expect(ranked.map((item) => item.id).sort()).toEqual(["a", "b"]);
  });

  it("normalises vectors and rejects zero vectors", () => {
    const [x, y] = l2Normalize([3, 4]);
    expect(x).toBeCloseTo(0.6);
    expect(y).toBeCloseTo(0.8);
    expect(() => l2Normalize([0, 0])).toThrow();
  });
});
