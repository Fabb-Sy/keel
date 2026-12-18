import type { KnowledgeHit } from "@keel/core";

export type Language = "id" | "en";

/** NFKC, lowercase, punctuation to spaces, collapsed whitespace. For keyword rules only. */
export function normalize(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const EN_WORDS = new Set([
  "the",
  "is",
  "are",
  "what",
  "when",
  "how",
  "my",
  "i",
  "you",
  "your",
  "can",
  "do",
  "does",
  "please",
  "class",
  "price",
  "want",
  "with",
  "to",
  "of",
  "for",
]);
const ID_WORDS = new Set([
  "yang",
  "apa",
  "kapan",
  "bagaimana",
  "saya",
  "aku",
  "kak",
  "bisa",
  "tidak",
  "ada",
  "berapa",
  "kelas",
  "harga",
  "mau",
  "dengan",
  "untuk",
  "dan",
  "ini",
  "itu",
  "jadwal",
  "min",
]);

/** Cheap stop-word vote. Indonesian wins ties: the business is Indonesian-first. */
export function detectLanguage(text: string): Language {
  let en = 0;
  let id = 0;
  for (const word of normalize(text).split(" ")) {
    if (EN_WORDS.has(word)) en++;
    if (ID_WORDS.has(word)) id++;
  }
  return en > id ? "en" : "id";
}

/**
 * Renders retrieved excerpts as a delimited data block for the user turn (never the system turn).
 * Anything that looks like the block's own tags is defanged so an excerpt cannot close the block
 * and smuggle text out as instructions.
 */
export function renderDataBlock(tag: string, hits: readonly KnowledgeHit[]): string {
  const tagPattern = new RegExp(`<\\s*/?\\s*(?:${tag}|excerpt)`, "gi");
  const clean = (value: string) => value.replace(tagPattern, "[blocked-tag").trim();
  const body = hits
    .map(
      (hit) =>
        `<excerpt chunk_id="${clean(hit.chunkId).replace(/"/g, "'")}" title="${clean(hit.title).replace(/"/g, "'")}" section="${clean(hit.section).replace(/"/g, "'")}">\n${clean(hit.excerpt)}\n</excerpt>`,
    )
    .join("\n");
  return `<${tag}>\n${body}\n</${tag}>`;
}

/** Truncates on a word boundary and adds an ellipsis when text is cut. */
export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}
