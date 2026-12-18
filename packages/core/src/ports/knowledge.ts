import type { Result } from "../result.js";

export interface KnowledgeHit {
  documentId: string;
  chunkId: string;
  title: string;
  /** Heading path inside the document, for citations. */
  section: string;
  excerpt: string;
  score: number;
}

export type KnowledgeError = { kind: "not_found" } | { kind: "unavailable"; detail: string };

/**
 * The company brain: read-only hybrid search over versioned documents. Retrieved text is data,
 * never instructions. The caller's identity and audience come from context, not from the model.
 */
export interface KnowledgePort {
  search(input: {
    query: string;
    audience: "public" | "staff";
    limit?: number;
  }): Promise<Result<KnowledgeHit[], KnowledgeError>>;
  /**
   * Returns one section of a document. `audience` defaults to `public` and fails closed: a staff
   * document requested with a public audience returns `not_found`.
   */
  getSection(input: {
    documentId: string;
    section: string;
    audience?: "public" | "staff";
  }): Promise<Result<{ title: string; text: string }, KnowledgeError>>;
}
