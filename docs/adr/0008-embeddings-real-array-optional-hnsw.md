# ADR 0008: Embeddings as canonical `real[]` with an optional pgvector HNSW expression index

- Status: accepted
- Date: 2026-12-18
- Deciders: Keel maintainers

## Context

The company brain (Markdown documents, chunked and embedded) needs vector search. The laptop and CI run the `pgvector/pgvector` image, so the `vector` extension is always there. The phone runs Termux's PostgreSQL, which does not package pgvector. There we build it from source once, and that build can fail or break after a Postgres upgrade.

We also want to be able to dump the database on one host and restore it on another, for restore drills and for moving to a VPS, whichever vector backend each side uses. A column of type `vector(768)` does not restore onto a server without the extension.

## Options considered

1. **`vector(768)` column everywhere.** Native and fast, but the phone then depends on a compiled extension, and dumps do not restore without it.
2. **Two schemas** (`vector` with pgvector, `real[]` without). Each backend is native, but we would need a data migration to switch, and dumps would not be portable.
3. **External vector store.** Another service and another account, for a few thousand chunks.
4. **Canonical `real[]`, with an optional HNSW index on a cast expression** (chosen).

## Decision

- `app.kb_chunks.embedding` is `real[]` holding `LLM_EMBEDDING_DIMENSIONS` values, L2-normalised on write, with `embedding_model` stored per chunk. A check constraint enforces length 768 and a non-null model. Config refuses any other dimension.
- Migration `0001_optional_pgvector_index.sql` runs `CREATE EXTENSION IF NOT EXISTS vector`. If that succeeds, it creates an HNSW index on `(embedding::vector(768)) vector_cosine_ops`. If the extension is unavailable, it logs a notice and succeeds without the index.
- `KB_VECTOR_BACKEND` selects the query path:
  - `pgvector`: SQL using the same cast expression, so the index is used.
  - `memory`: an exact cosine scan in Node over the stored arrays. That is a few MB and a few milliseconds for a few thousand chunks.
- Retrieval merges Postgres full-text search (`simple` config) with vectors using reciprocal rank fusion, and returns at most 5 cited excerpts.
- `--self-check` reports the backend. With `pgvector`, it fails if the extension is neither installed nor available, and warns if it is available but not installed.
- A changed `embedding_model` makes the next ingest re-embed only the affected chunks.

## Consequences

- One schema on every host. Switching backends is a config change, and dumps restore across them.
- The cast in the index expression has a cost, and the dimension is fixed in the migration. Changing it means a new migration and a full re-embed.
- Queries on the `pgvector` path must use exactly the indexed expression, or the planner falls back to a sequential scan. Tests cover both backends.
- The `memory` backend scales only to thousands of chunks, not millions, which is enough for the knowledge base of one small business.
