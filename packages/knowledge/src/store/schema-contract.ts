/**
 * The columns the Postgres backend reads and writes. `@keel/db` owns the real schema and its
 * migrations; this file is the contract this package needs from it. Column names match the
 * `@keel/db` Drizzle schema (snake_case).
 *
 * ```sql
 * create table app.kb_documents (
 *   id             uuid primary key default gen_random_uuid(),
 *   doc_key        text not null unique,            -- front matter `id`, stable across renames
 *   path           text not null unique,            -- source path relative to the KB directory
 *   title          text not null,
 *   owner          text,
 *   audience       text not null default 'public',  -- check: 'public' | 'staff'
 *   status         text not null default 'published',
 *   lang           text,
 *   effective_date date,                            -- calendar days in the configured time zone
 *   review_date    date,                            -- same
 *   expiry_date    date,                            -- optional end of validity
 *   content_hash   text not null,
 *   revision       integer not null default 1,      -- bumped on every publish
 *   created_at     timestamptz not null default now(),
 *   updated_at     timestamptz not null default now()
 * );
 *
 * create table app.kb_chunks (
 *   id              uuid primary key default gen_random_uuid(),
 *   document_id     uuid not null references app.kb_documents(id) on delete cascade,
 *   ordinal         integer not null,
 *   section         text not null,
 *   content         text not null,
 *   token_count     integer,
 *   content_hash    text,                           -- lets ingestion re-embed only changed chunks
 *   embedding       real[],                         -- canonical, LLM_EMBEDDING_DIMENSIONS L2-normalised values
 *   embedding_model text,
 *   content_tsv     tsvector generated always as (to_tsvector('simple', content)) stored,
 *   created_at      timestamptz not null default now(),
 *   unique (document_id, ordinal)
 * );
 * create index kb_chunks_content_tsv_idx on app.kb_chunks using gin (content_tsv);
 *
 * -- Optional migration, only when `create extension vector` succeeds (RND 3.10):
 * create index kb_chunks_embedding_hnsw_idx on app.kb_chunks
 *   using hnsw ((embedding::vector(768)) vector_cosine_ops);
 * ```
 */
export const KB_DOCUMENTS_TABLE = "app.kb_documents";
export const KB_CHUNKS_TABLE = "app.kb_chunks";

/** Columns required by this adapter, present in the initial `@keel/db` migration. */
export const KB_SCHEMA_ADDITIONS = {
  kb_documents: [
    "doc_key text not null unique",
    "lang text",
    "expiry_date date",
    "revision integer not null default 1",
  ],
  kb_chunks: ["content_hash text"],
  /** Calendar dates used in the visibility filter. */
  kb_documents_types: ["effective_date date", "review_date date"],
} as const;
