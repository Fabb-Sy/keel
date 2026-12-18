-- Optional pgvector index (RND 3.10). kb_chunks.embedding stays canonical real[] on both vector
-- backends. When the extension is available (Docker, CI, phone with a pgvector build) this adds
-- an HNSW expression index; queries must use the same expression: (embedding::vector(768)).
-- Without the extension (KB_VECTOR_BACKEND=memory) it is skipped and the migration still succeeds.
DO $$
BEGIN
  BEGIN
    CREATE EXTENSION IF NOT EXISTS vector;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'pgvector is not available (%); skipping the vector index', SQLERRM;
    RETURN;
  END;
  EXECUTE 'CREATE INDEX IF NOT EXISTS kb_chunks_embedding_hnsw_idx ON app.kb_chunks '
    'USING hnsw ((embedding::vector(768)) vector_cosine_ops)';
END
$$;
