import { type SQL, sql } from "drizzle-orm";
import { MERGED_SECTION_SEPARATOR, SECTION_SEPARATOR } from "../chunking.js";
import { reciprocalRankFusion, tokenize, vectorRank } from "../ranking.js";
import type {
  Audience,
  KbChunk,
  KbDocument,
  KnowledgeStore,
  StoredDocumentState,
  StoreSearchHit,
  StoreSearchInput,
  StoreSection,
  StoreSectionInput,
} from "../types.js";
import { isVisible, sectionText } from "./visibility.js";

type Row = Record<string, unknown>;

/**
 * The slice of a Drizzle database this backend needs. A `@keel/db` `Database` (or a transaction)
 * fits through `createDrizzleExecutor`.
 */
export interface SqlExecutor {
  execute(query: SQL): Promise<Row[]>;
  transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T>;
}

interface DrizzleLike {
  execute(query: SQL): PromiseLike<unknown>;
  transaction<T>(fn: (tx: DrizzleLike) => Promise<T>): Promise<T>;
}

/** Adapts a Drizzle database (postgres.js or node-postgres driver) to `SqlExecutor`. */
export function createDrizzleExecutor(db: DrizzleLike): SqlExecutor {
  return {
    async execute(query) {
      const result = await db.execute(query);
      if (Array.isArray(result)) return result as Row[];
      if (typeof result === "object" && result !== null && "rows" in result) {
        const rows = (result as { rows: unknown }).rows;
        if (Array.isArray(rows)) return rows as Row[];
      }
      throw new Error("unexpected result shape from db.execute");
    },
    transaction: (fn) => db.transaction((tx) => fn(createDrizzleExecutor(tx))),
  };
}

export interface PostgresKnowledgeStoreOptions {
  db: SqlExecutor;
  /** `LLM_EMBEDDING_DIMENSIONS`; used in the `vector(n)` cast so the HNSW expression index applies. */
  dimensions: number;
  /**
   * `pgvector`: vector candidates ranked in SQL with `<=>`. `node`: the pgvector extension is not
   * available (`KB_VECTOR_BACKEND=memory`), so vectors are cached in Node and scanned with exact
   * cosine while the lexical set still comes from Postgres FTS.
   */
  vectorSearch: "pgvector" | "node";
}

const INSERT_BATCH = 100;

/**
 * Postgres backend: FTS (`simple` config) plus vectors stored as canonical `real[]`, fused with
 * reciprocal rank fusion. The audience and effective-date filters apply to both candidate sets.
 * Table layout: see `schema-contract.ts`.
 */
export function createPostgresKnowledgeStore(
  options: PostgresKnowledgeStoreOptions,
): KnowledgeStore {
  const { db } = options;
  if (
    !Number.isInteger(options.dimensions) ||
    options.dimensions <= 0 ||
    options.dimensions > 16000
  ) {
    throw new Error(`invalid embedding dimensions: ${options.dimensions}`);
  }
  const { dimensions } = options;
  const nodeIndex = createNodeVectorCache(db);

  return {
    async getDocumentState(documentId: string): Promise<StoredDocumentState | null> {
      const rows = await db.execute(sql`
        select d.content_hash as doc_hash, d.revision, c.content_hash as chunk_hash,
               c.embedding_model, c.embedding
        from app.kb_documents d
        left join app.kb_chunks c on c.document_id = d.id
        where d.doc_key = ${documentId}
        order by c.ordinal`);
      const first = rows[0];
      if (!first) return null;
      return {
        contentHash: String(first.doc_hash),
        revision: Number(first.revision),
        chunks: rows
          .filter((row) => row.chunk_hash != null && row.embedding != null)
          .map((row) => ({
            contentHash: String(row.chunk_hash),
            embeddingModel: String(row.embedding_model),
            embedding: parseRealArray(row.embedding),
          })),
      };
    },

    async listDocumentIds(): Promise<string[]> {
      const rows = await db.execute(sql`select doc_key from app.kb_documents order by doc_key`);
      return rows.map((row) => String(row.doc_key));
    },

    async publishDocument({ document, chunks }): Promise<{ revision: number }> {
      for (const chunk of chunks) {
        if (chunk.documentId !== document.id) {
          throw new Error(`chunk ${chunk.id} does not belong to document ${document.id}`);
        }
        if (chunk.embedding.length !== dimensions) throw new Error("invalid chunk embedding size");
      }
      const result = await db.transaction(async (tx) => {
        const [saved] = await tx.execute(upsertDocumentSql(document));
        if (!saved) throw new Error(`upsert of document ${document.id} returned no row`);
        await tx.execute(sql`delete from app.kb_chunks where document_id = ${saved.id}`);
        for (let start = 0; start < chunks.length; start += INSERT_BATCH) {
          await tx.execute(
            insertChunksSql(String(saved.id), chunks.slice(start, start + INSERT_BATCH)),
          );
        }
        return { revision: Number(saved.revision) };
      });
      nodeIndex.invalidate();
      return result;
    },

    async deleteDocuments(documentIds: readonly string[]): Promise<number> {
      if (documentIds.length === 0) return 0;
      const rows = await db.execute(sql`
        delete from app.kb_documents where doc_key in (${list(documentIds)}) returning doc_key`);
      nodeIndex.invalidate();
      return rows.length;
    },

    async search(input: StoreSearchInput): Promise<StoreSearchHit[]> {
      if (input.embedding !== null && input.embedding.length !== dimensions) {
        throw new Error(
          `query embedding has ${input.embedding.length} dimensions, expected ${dimensions}`,
        );
      }
      if (options.vectorSearch === "pgvector") {
        // The extension is optional even when this deployment prefers pgvector. A missing
        // extension must never reach the parser as a vector cast, even inside a SQL CASE.
        const [extension] =
          input.embedding === null
            ? []
            : await db.execute(sql`select 1 from pg_catalog.pg_extension where extname = 'vector'`);
        if (input.embedding === null || extension) {
          const rows = await db.execute(hybridSearchSql(input, sql.raw(`vector(${dimensions})`)));
          return rows.map(toHit);
        }
      }

      const lexical = await db.execute(lexicalCandidatesSql(input));
      const vectorList =
        input.embedding === null
          ? []
          : vectorRank(
              Float32Array.from(input.embedding),
              (await nodeIndex.load()).filter(
                (entry) =>
                  entry.embeddingModel === input.embeddingModel &&
                  isVisible(entry, input.audiences, input.asOf),
              ),
              input.candidateLimit,
            );
      const fused = reciprocalRankFusion(
        [vectorList, lexical.map((row) => ({ id: String(row.id) }))],
        input.rrfK,
      ).slice(0, input.limit);
      if (fused.length === 0) return [];

      const rows = await db.execute(sql`
        select d.doc_key as document_id, c.id::text as chunk_id, d.title, c.section, c.content
        from app.kb_chunks c join app.kb_documents d on d.id = c.document_id
        where c.id::text in (${list(fused.map((hit) => hit.id))})
          and ${visibilityFilter(input.audiences, input.asOf)}`);
      const byId = new Map(rows.map((row) => [String(row.chunk_id), row]));
      return fused.flatMap(({ id, score }) => {
        const row = byId.get(id);
        return row ? [toHit({ ...row, score })] : [];
      });
    },

    async getSection(input: StoreSectionInput): Promise<StoreSection | null> {
      const prefix = `${input.section}${SECTION_SEPARATOR}`;
      const rows = await db.execute(sql`
        select d.title, c.ordinal, c.section, c.content
        from app.kb_chunks c join app.kb_documents d on d.id = c.document_id
        where d.doc_key = ${input.documentId}
          and ${visibilityFilter(input.audiences, input.asOf)}
          and (
            d.title = ${input.section}
            or c.section = ${input.section}
            or starts_with(c.section, ${prefix})
            or starts_with(${input.section}, c.section || ${SECTION_SEPARATOR})
            or strpos(c.section, ${MERGED_SECTION_SEPARATOR}) > 0
          )
        order by c.ordinal`);
      const chunks = rows.flatMap((row) => {
        const section = String(row.section);
        const text = sectionText(String(row.title), section, String(row.content), input.section);
        return text === null ? [] : [{ ordinal: Number(row.ordinal), section, text }];
      });
      return chunks.length === 0 ? null : { title: String(rows[0]?.title), chunks };
    },
  };
}

const MAX_TSQUERY_TERMS = 64;

/** Audience and effective-date filter over `d` (documents), shared by every query. */
export function visibilityFilter(audiences: readonly Audience[], asOf: string): SQL {
  if (audiences.length === 0) return sql`false`;
  return sql`(d.audience in (${list(audiences)})
    and d.status = 'published'
    and d.effective_date <= ${asOf}::date
    and (d.expiry_date is null or d.expiry_date > ${asOf}::date))`;
}

/** OR query over the normalised query terms; terms are letters and digits only. */
export function toTsQuery(text: string): string {
  return [...new Set(tokenize(text))]
    .slice(0, MAX_TSQUERY_TERMS)
    .map((term) => `"${term}"`)
    .join(" OR ");
}

/**
 * One round trip: top `candidateLimit` by cosine distance and top `candidateLimit` by `ts_rank_cd`,
 * both under the same visibility filter, fused with `sum(1 / (k + rank))`.
 */
export function hybridSearchSql(input: StoreSearchInput, vectorType: SQL): SQL {
  const filter = visibilityFilter(input.audiences, input.asOf);
  const vec =
    input.embedding === null
      ? sql`select null::uuid as id, null::bigint as rank where false`
      : sql`select id, row_number() over (order by distance) as rank from (
          select c.id, (c.embedding::${vectorType}) <=> ${toVectorLiteral(input.embedding)}::${vectorType} as distance
          from app.kb_chunks c join app.kb_documents d on d.id = c.document_id
          where ${filter} and c.embedding is not null and c.embedding_model = ${input.embeddingModel}
          order by distance
          limit ${input.candidateLimit}
        ) v`;
  return sql`
    with vec as (${vec}),
    lex as (${lexicalRankedSql(input, filter)}),
    fused as (
      select id, sum(1.0 / (${input.rrfK} + rank)) as score
      from (select id, rank from vec union all select id, rank from lex) ranked
      group by id
    )
    select d.doc_key as document_id, c.id::text as chunk_id, d.title, c.section, c.content,
           f.score::float8 as score
    from fused f
    join app.kb_chunks c on c.id = f.id
    join app.kb_documents d on d.id = c.document_id
    order by f.score desc, c.id
    limit ${input.limit}`;
}

/** Lexical candidates only, for the `node` vector mode (fusion happens in Node). */
export function lexicalCandidatesSql(input: StoreSearchInput): SQL {
  return sql`select id::text as id, rank from (${lexicalRankedSql(
    input,
    visibilityFilter(input.audiences, input.asOf),
  )}) l order by rank`;
}

function lexicalRankedSql(input: StoreSearchInput, filter: SQL): SQL {
  const tsQuery = toTsQuery(input.text);
  if (tsQuery === "") return sql`select null::uuid as id, null::bigint as rank where false`;
  return sql`select id, row_number() over (order by lexical_score desc, id) as rank from (
      select c.id, ts_rank_cd(c.content_tsv, q.query) as lexical_score
      from app.kb_chunks c
      join app.kb_documents d on d.id = c.document_id
      cross join websearch_to_tsquery('simple', ${tsQuery}) as q(query)
      where ${filter} and c.content_tsv @@ q.query
      order by lexical_score desc, c.id
      limit ${input.candidateLimit}
    ) l`;
}

function upsertDocumentSql(document: KbDocument): SQL {
  return sql`
    insert into app.kb_documents (doc_key, path, title, owner, audience, status, lang,
      effective_date, review_date, expiry_date, content_hash, revision)
    values (${document.id}, ${document.sourcePath}, ${document.title}, ${document.owner},
      ${document.audience}, ${document.status ?? "published"}, ${document.lang}, ${document.effectiveDate}::date,
      ${document.reviewDate}::date, ${document.expiryDate}::date, ${document.contentHash}, 1)
    on conflict (doc_key) do update set
      path = excluded.path, title = excluded.title, owner = excluded.owner,
      audience = excluded.audience, status = excluded.status, lang = excluded.lang,
      effective_date = excluded.effective_date, review_date = excluded.review_date,
      expiry_date = excluded.expiry_date, content_hash = excluded.content_hash,
      revision = app.kb_documents.revision + 1, updated_at = now()
    returning id, revision`;
}

function insertChunksSql(documentRowId: string, chunks: readonly KbChunk[]): SQL {
  const values = chunks.map(
    (chunk) => sql`(${documentRowId}::uuid, ${chunk.ordinal}, ${chunk.section}, ${chunk.text},
      ${chunk.tokenCount}, ${chunk.contentHash}, ${chunk.embeddingModel},
      ${toRealArrayLiteral(chunk.embedding)}::real[])`,
  );
  return sql`insert into app.kb_chunks (document_id, ordinal, section, content, token_count,
      content_hash, embedding_model, embedding)
    values ${sql.join(values, sql`, `)}`;
}

function list(values: readonly string[]): SQL {
  return sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  );
}

function toHit(row: Row): StoreSearchHit {
  return {
    documentId: String(row.document_id),
    chunkId: String(row.chunk_id),
    title: String(row.title),
    section: String(row.section),
    text: String(row.content),
    score: Number(row.score),
  };
}

/** pgvector text input: `[0.1,0.2,...]`. */
export function toVectorLiteral(vector: readonly number[]): string {
  return `[${vector.map(formatFloat).join(",")}]`;
}

/** Postgres array text input: `{0.1,0.2,...}`; passed as one parameter, never interpolated. */
export function toRealArrayLiteral(vector: readonly number[]): string {
  return `{${vector.map(formatFloat).join(",")}}`;
}

function formatFloat(value: number): string {
  if (!Number.isFinite(value)) throw new Error("embedding contains a non-finite value");
  return String(value);
}

/** Accepts a `real[]` as the driver returns it: a number array or the `{...}` text form. */
export function parseRealArray(value: unknown): number[] {
  if (Array.isArray(value)) return value.map(Number);
  if (typeof value === "string") {
    const inner = value.trim().replace(/^\{/, "").replace(/\}$/, "");
    return inner === "" ? [] : inner.split(",").map(Number);
  }
  throw new Error("embedding column is not an array");
}

interface CachedVector {
  id: string;
  audience: Audience;
  effectiveDate: string;
  expiryDate: string | null;
  embeddingModel: string;
  embedding: Float32Array;
}

/**
 * Keeps every chunk vector in memory for the `node` mode and reloads it only when the documents
 * table changes (count, revisions or last update), so a query costs one cheap fingerprint read.
 */
function createNodeVectorCache(db: SqlExecutor): {
  load(): Promise<CachedVector[]>;
  invalidate(): void;
} {
  let fingerprint: string | null = null;
  let vectors: CachedVector[] = [];

  return {
    invalidate() {
      fingerprint = null;
      vectors = [];
    },
    async load() {
      const [stamp] = await db.execute(sql`
        select count(*)::text as n, coalesce(sum(revision), 0)::text as revisions,
               coalesce(max(updated_at)::text, '') as updated
        from app.kb_documents where status = 'published'`);
      const next = `${stamp?.n}:${stamp?.revisions}:${stamp?.updated}`;
      if (next === fingerprint) return vectors;

      const rows = await db.execute(sql`
        select c.id::text as id, d.audience, d.effective_date::date::text as effective_date,
               d.expiry_date::date::text as expiry_date, c.embedding_model, c.embedding
        from app.kb_chunks c join app.kb_documents d on d.id = c.document_id
        where d.status = 'published' and c.embedding is not null`);
      // An unknown audience value or missing effective_date is dropped, never widened to public.
      vectors = rows.flatMap((row) => {
        const audience = row.audience;
        if ((audience !== "public" && audience !== "staff") || row.effective_date == null) {
          return [];
        }
        return [
          {
            id: String(row.id),
            audience,
            effectiveDate: String(row.effective_date).slice(0, 10),
            expiryDate: row.expiry_date == null ? null : String(row.expiry_date).slice(0, 10),
            embeddingModel: String(row.embedding_model),
            embedding: Float32Array.from(parseRealArray(row.embedding)),
          },
        ];
      });
      fingerprint = next;
      return vectors;
    },
  };
}
