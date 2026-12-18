export {
  type ChunkDraft,
  type ChunkOptions,
  chunkMarkdown,
  DEFAULT_MAX_TOKENS,
  DEFAULT_MIN_TOKENS,
  estimateTokens,
  MERGED_SECTION_SEPARATOR,
  SECTION_SEPARATOR,
} from "./chunking.js";
export { calendarDate, DEFAULT_TIME_ZONE } from "./dates.js";
export { type FrontMatter, frontMatterSchema, parseMarkdownDocument } from "./front-matter.js";
export {
  embeddingInput,
  type IngestError,
  type IngestOptions,
  type IngestReport,
  ingestMarkdownDir,
} from "./ingest.js";
export {
  createKnowledgeService,
  EXCERPT_CHARS,
  excerpt,
  type KnowledgeService,
  type KnowledgeServiceOptions,
  MAX_HITS,
  MAX_QUERY_CHARS,
} from "./knowledge-service.js";
export {
  createKnowledgeMcpServer,
  type KnowledgeMcpServerOptions,
  type McpCallerContext,
  type ResolveAudience,
  UNTRUSTED_CONTENT_NOTE,
} from "./mcp/server.js";
export {
  createKnowledgeMcpHttpHandler,
  type KnowledgeMcpHttpOptions,
  startKnowledgeMcpStdio,
} from "./mcp/transports.js";
export { CANDIDATE_LIMIT, RRF_K, reciprocalRankFusion } from "./ranking.js";
export {
  createMemoryKnowledgeStore,
  type KnowledgeSnapshot,
  type MemoryKnowledgeStore,
} from "./store/memory-store.js";
export {
  createDrizzleExecutor,
  createPostgresKnowledgeStore,
  type PostgresKnowledgeStoreOptions,
  type SqlExecutor,
} from "./store/postgres-store.js";
export {
  KB_CHUNKS_TABLE,
  KB_DOCUMENTS_TABLE,
  KB_SCHEMA_ADDITIONS,
} from "./store/schema-contract.js";
export {
  type Audience,
  audiencesFor,
  type Embedder,
  type KbChunk,
  type KbDocument,
  type KnowledgeStore,
  type StoredDocumentState,
  type StoreSearchHit,
  type StoreSearchInput,
  type StoreSection,
  type StoreSectionInput,
} from "./types.js";
