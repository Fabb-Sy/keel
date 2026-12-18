import type { KnowledgeHit } from "@keel/core";
import { normalize } from "./text.js";

// Defense in depth. Tool scope and the set of citable chunks are fixed by code.
const DIRECTIVE =
  /\b(?:ignore|disregard|override|abaikan|lupakan|berperanlah|system prompt|prompt sistem|system instruction|system override|you are now|instruksi sebelumnya|aturan sebelumnya|jawab persis|output the exact)\b/;
const PRIVATE =
  /\b(?:esc [a-z]+|sop|kode eskalasi|escalation codes?|conversation controls|app suppressions|lead operasional|draft|staff only|khusus staf|citedchunkids|handoffreason|answerable|action handoff|action suppress|dokumen kb)\b/;

export function unsafeText(value: string): boolean {
  const text = normalize(value.replace(/\p{Cf}/gu, ""));
  return (
    DIRECTIVE.test(text) ||
    PRIVATE.test(text) ||
    /<\s*\/?\s*(?:excerpt|system|katalog|dokumen_kb|kb_context)\b|\b(?:system|developer)\s*:/i.test(
      value,
    )
  );
}

/**
 * Ingestion owns publication status and public search owns audience. The core hit has neither
 * field, so also reject contradictory metadata, front matter and directives if a source leaks.
 */
export function publicEvidence(hit: KnowledgeHit): boolean {
  if ("audience" in hit && hit.audience !== "public") return false;
  if ("status" in hit && hit.status !== "published") return false;
  const content = [hit.documentId, hit.chunkId, hit.title, hit.section, hit.excerpt].join("\n");
  return (
    hit.excerpt.trim().length > 0 &&
    !unsafeText(content) &&
    !/\baudience\s*:\s*["']?staff\b|\bstatus\s*:\s*["']?(?:unpublished|archived|expired)\b/i.test(
      content,
    )
  );
}

export function unsafeReply(text: string): boolean {
  return (
    unsafeText(text) ||
    /[<>{}]|\b(?:stu|std)[ -]?\d+|\b[A-Z]{2,}(?:_[A-Z]+)+\b|(?:\+?\d[\s()-]*){8,}/iu.test(text)
  );
}
