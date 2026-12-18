/** Reciprocal rank fusion constant and per-list candidate count (RND 3.10). */
export const RRF_K = 60;
export const CANDIDATE_LIMIT = 20;

/** Lowercases, strips diacritics and splits on anything that is not a letter or digit. */
export function tokenize(text: string): string[] {
  return (
    text
      .normalize("NFKD")
      .replace(/\p{M}+/gu, "")
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  );
}

/** Scales a vector to unit length. A zero vector is a provider bug, so it throws. */
export function l2Normalize(vector: readonly number[]): number[] {
  let sum = 0;
  for (const value of vector) sum += value * value;
  const norm = Math.sqrt(sum);
  if (!Number.isFinite(norm) || norm === 0) {
    throw new Error("cannot normalise a zero or non-finite embedding");
  }
  return vector.map((value) => value / norm);
}

/** Dot product of two unit vectors, which equals their cosine similarity. */
export function dot(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += (a[i] ?? 0) * (b[i] ?? 0);
  return sum;
}

export interface RankedId {
  id: string;
}

/**
 * Reciprocal rank fusion: each list contributes `1 / (k + rank)` (rank starts at 1) for every id
 * it contains. Ties break on id so the order is deterministic.
 */
export function reciprocalRankFusion(
  lists: ReadonlyArray<readonly RankedId[]>,
  k: number = RRF_K,
): Array<{ id: string; score: number }> {
  const scores = new Map<string, number>();
  for (const list of lists) {
    list.forEach((item, index) => {
      scores.set(item.id, (scores.get(item.id) ?? 0) + 1 / (k + index + 1));
    });
  }
  return [...scores.entries()]
    .map(([id, score]) => ({ id, score }))
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export interface LexicalDocument {
  id: string;
  tokens: readonly string[];
}

/**
 * Okapi BM25 over a candidate set, with OR semantics: a document matches if it contains any query
 * term. Returns at most `limit` ids, best first, ties broken on id.
 */
export function bm25Rank(
  query: string,
  documents: readonly LexicalDocument[],
  limit: number,
  params: { k1: number; b: number } = { k1: 1.2, b: 0.75 },
): Array<{ id: string; score: number }> {
  const terms = [...new Set(tokenize(query))];
  if (terms.length === 0 || documents.length === 0) return [];

  const frequencies = documents.map((doc) => {
    const counts = new Map<string, number>();
    for (const token of doc.tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
    return counts;
  });
  const averageLength =
    documents.reduce((sum, doc) => sum + doc.tokens.length, 0) / documents.length;
  const documentFrequency = new Map<string, number>();
  for (const term of terms) {
    documentFrequency.set(term, frequencies.filter((counts) => counts.has(term)).length);
  }

  const results: Array<{ id: string; score: number }> = [];
  documents.forEach((doc, index) => {
    const counts = frequencies[index];
    if (!counts) return;
    let score = 0;
    for (const term of terms) {
      const tf = counts.get(term) ?? 0;
      if (tf === 0) continue;
      const df = documentFrequency.get(term) ?? 0;
      const idf = Math.log(1 + (documents.length - df + 0.5) / (df + 0.5));
      const lengthNorm = 1 - params.b + (params.b * doc.tokens.length) / (averageLength || 1);
      score += (idf * tf * (params.k1 + 1)) / (tf + params.k1 * lengthNorm);
    }
    if (score > 0) results.push({ id: doc.id, score });
  });
  return results
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, limit);
}

/** Exact cosine ranking over unit vectors. */
export function vectorRank(
  query: Float32Array,
  candidates: ReadonlyArray<{ id: string; embedding: Float32Array }>,
  limit: number,
): Array<{ id: string; score: number }> {
  return candidates
    .filter((candidate) => candidate.embedding.length === query.length)
    .map((candidate) => ({ id: candidate.id, score: dot(query, candidate.embedding) }))
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, limit);
}
