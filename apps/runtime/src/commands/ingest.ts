import type { Config } from "@keel/config";
import type { Clock, Result } from "@keel/core";
import type { Database } from "@keel/db";
import {
  createDrizzleExecutor,
  createPostgresKnowledgeStore,
  type Embedder,
  type IngestError,
  type IngestReport,
  ingestMarkdownDir,
} from "@keel/knowledge";
import { createEmbedder, createFakeEmbedder, llmConfigFromEnv, parseLlmConfig } from "@keel/llm";

export interface RunIngestOptions {
  db: Database;
  embedder: Embedder;
  /** Markdown knowledge base directory, for example `examples/demo-academy/kb`. */
  dir: string;
  /** `KB_VECTOR_BACKEND`: `pgvector` ranks in SQL, `memory` scans vectors in Node. */
  vectorBackend?: "pgvector" | "memory";
  clock?: Clock;
}

/**
 * Syncs a Markdown knowledge base into `app.kb_documents` and `app.kb_chunks`. Unchanged
 * documents are skipped and unchanged chunks reuse their stored embeddings, so a re-run costs no
 * embedding calls.
 */
export async function runIngest(
  options: RunIngestOptions,
): Promise<Result<IngestReport, IngestError>> {
  const store = createPostgresKnowledgeStore({
    db: createDrizzleExecutor(options.db),
    dimensions: options.embedder.dimensions,
    vectorSearch: options.vectorBackend === "memory" ? "node" : "pgvector",
  });
  return ingestMarkdownDir({
    dir: options.dir,
    store,
    embedder: options.embedder,
    ...(options.clock ? { clock: options.clock } : {}),
  });
}

/** The `@keel/llm` embedder shape (returns vectors plus a token count). */
export interface LlmEmbedderLike {
  readonly model: string;
  readonly dimensions: number;
  embed(
    texts: readonly string[],
    options?: { purpose?: "query" | "document" },
  ): Promise<{ vectors: number[][] }>;
}

/** Adapts a `@keel/llm` embedder to the `@keel/knowledge` `Embedder` port. */
export function toKnowledgeEmbedder(embedder: LlmEmbedderLike): Embedder {
  return {
    model: embedder.model,
    dimensions: embedder.dimensions,
    embed: async (texts) => (await embedder.embed(texts, { purpose: "document" })).vectors,
    embedQuery: async (texts) => (await embedder.embed(texts, { purpose: "query" })).vectors,
  };
}

/**
 * The embedder for ingestion, from config (`LLM_EMBEDDING_MODEL`, `LLM_EMBEDDING_DIMENSIONS`).
 * `fake` uses the offline feature-hashing embedder: no network, no quota, useful for smoke runs.
 * The training guard of `@keel/llm` applies to the real one.
 */
export function createIngestEmbedder(config: Config, options: { fake?: boolean } = {}): Embedder {
  if (options.fake) {
    return toKnowledgeEmbedder(createFakeEmbedder({ dimensions: config.LLM_EMBEDDING_DIMENSIONS }));
  }
  const { llm, embedding } = llmConfigFromEnv(config);
  const parsed = parseLlmConfig(llm);
  return toKnowledgeEmbedder(
    createEmbedder({
      model: embedding.model,
      dimensions: embedding.dimensions,
      providers: parsed.providers,
      privacy: parsed.privacy,
    }),
  );
}
