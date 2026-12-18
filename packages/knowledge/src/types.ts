/** Who may read a document. Public callers never see staff documents. */
export type Audience = "public" | "staff";

/**
 * Turns text into vectors. Injected so the model is configuration (`LLM_EMBEDDING_MODEL`,
 * `LLM_EMBEDDING_DIMENSIONS`), never hard-coded here. Throw `RetryableError` for transient
 * provider failures; this package does not retry.
 */
export interface Embedder {
  readonly model: string;
  readonly dimensions: number;
  /** Embeds document passages (ingestion). */
  embed(texts: string[]): Promise<number[][]>;
  /**
   * Optional query-side embedding, for models that embed queries differently (task types,
   * `query:` prefixes). Falls back to `embed` when absent.
   */
  embedQuery?(texts: string[]): Promise<number[][]>;
}

/** Document metadata as published to a store. Dates are ISO `YYYY-MM-DD`. */
export interface KbDocument {
  id: string;
  title: string;
  owner: string;
  /** Snapshots from before status was stored contain only published documents. */
  status?: "draft" | "published";
  audience: Audience;
  lang: string;
  effectiveDate: string;
  reviewDate: string;
  expiryDate: string | null;
  sourcePath: string;
  /** Hash of the document metadata and every chunk hash; changes on any content change. */
  contentHash: string;
}

/** A chunk ready to store: text plus its L2-normalised embedding. */
export interface KbChunk {
  id: string;
  documentId: string;
  ordinal: number;
  /** Heading path, for citations (for example `Refunds > Eligibility`). */
  section: string;
  text: string;
  tokenCount: number;
  /** Hash of the embedding input (title, section and text). */
  contentHash: string;
  embeddingModel: string;
  embedding: number[];
}

/** What a store already holds for one document, so ingestion can skip or reuse work. */
export interface StoredDocumentState {
  contentHash: string;
  revision: number;
  chunks: Array<{ contentHash: string; embeddingModel: string; embedding: number[] }>;
}

export interface StoreSearchInput {
  /** The raw query text, used for the lexical candidate set. */
  text: string;
  /** L2-normalised query vector, or null to run lexical-only (embedder unavailable). */
  embedding: number[] | null;
  /** Only chunks embedded with this model are vector candidates. */
  embeddingModel: string;
  /** Audiences the caller may read. */
  audiences: readonly Audience[];
  /** Today's date (`YYYY-MM-DD`) for the effective and expiry filters. */
  asOf: string;
  /** Candidates taken from each ranked list before fusion. */
  candidateLimit: number;
  /** Reciprocal rank fusion constant. */
  rrfK: number;
  /** Hits returned after fusion. */
  limit: number;
}

export interface StoreSearchHit {
  documentId: string;
  chunkId: string;
  title: string;
  section: string;
  text: string;
  score: number;
}

export interface StoreSectionInput {
  documentId: string;
  section: string;
  audiences: readonly Audience[];
  asOf: string;
}

export interface StoreSection {
  title: string;
  chunks: Array<{ ordinal: number; section: string; text: string }>;
}

/**
 * Persistence and retrieval for the company brain. Every backend applies the audience and
 * effective-date filters to both candidate sets before fusion.
 */
export interface KnowledgeStore {
  getDocumentState(documentId: string): Promise<StoredDocumentState | null>;
  listDocumentIds(): Promise<string[]>;
  /** Replaces the document and all its chunks atomically; returns the new revision. */
  publishDocument(input: {
    document: KbDocument;
    chunks: KbChunk[];
  }): Promise<{ revision: number }>;
  /** Deletes documents and their chunks; returns how many documents were removed. */
  deleteDocuments(documentIds: readonly string[]): Promise<number>;
  search(input: StoreSearchInput): Promise<StoreSearchHit[]>;
  /** Chunks of a section and its subsections, in document order, or null when not visible. */
  getSection(input: StoreSectionInput): Promise<StoreSection | null>;
}

/** Audiences a caller may read: staff read everything, public reads public only. */
export function audiencesFor(audience: Audience): readonly Audience[] {
  return audience === "staff" ? ["public", "staff"] : ["public"];
}
