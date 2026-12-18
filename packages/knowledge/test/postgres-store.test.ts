import { type SQL, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import {
  createPostgresKnowledgeStore,
  hybridSearchSql,
  lexicalCandidatesSql,
  parseRealArray,
  type SqlExecutor,
  toRealArrayLiteral,
  toTsQuery,
  visibilityFilter,
} from "../src/store/postgres-store.js";
import type { KbChunk, KbDocument, StoreSearchInput } from "../src/types.js";

const dialect = new PgDialect();
const render = (query: SQL) => dialect.sqlToQuery(query);

const input: StoreSearchInput = {
  text: "Refund after two sessions?",
  embedding: [0.6, 0.8],
  embeddingModel: "fake-embedding-v1",
  audiences: ["public"],
  asOf: "2026-12-17",
  candidateLimit: 20,
  rrfK: 60,
  limit: 5,
};

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

describe("postgres hybrid search SQL", () => {
  it("ranks by pgvector distance and FTS, filters both sets, and fuses with RRF", () => {
    const { sql: text, params } = render(hybridSearchSql(input, sql.raw("vector(768)")));
    expect(text).toContain("(c.embedding::vector(768)) <=> $");
    expect(text).toContain("websearch_to_tsquery('simple', $");
    expect(text).toContain("ts_rank_cd(c.content_tsv, q.query)");
    expect(text).toContain("sum(1.0 / ($");
    // The audience and effective-date filter appears once per candidate set.
    expect(count(text, "d.audience in (")).toBe(2);
    expect(count(text, "d.status = 'published'")).toBe(2);
    expect(count(text, "d.effective_date <=")).toBe(2);
    expect(count(text, "d.expiry_date is null or d.expiry_date >")).toBe(2);
    expect(params).toContain("[0.6,0.8]");
    expect(params).toContain('"refund" OR "after" OR "two" OR "sessions"');
    expect(params).toContain(60);
    expect(params).toContain(20);
    expect(params).not.toContain("staff");
  });

  it("drops the vector set when there is no query embedding", () => {
    const { sql: text } = render(
      hybridSearchSql({ ...input, embedding: null }, sql.raw("vector(768)")),
    );
    expect(text).not.toContain("<=>");
    expect(text).toContain("websearch_to_tsquery");
  });

  it("builds safe OR tsqueries and array literals", () => {
    expect(toTsQuery("refund & (drop) | 'x'")).toBe('"refund" OR "drop" OR "x"');
    expect(toTsQuery("'; DROP TABLE app.kb_chunks; -- <-> : * ! \\ \u0000")).toBe(
      '"drop" OR "table" OR "app" OR "kb" OR "chunks"',
    );
    expect(toTsQuery("?!")).toBe("");
    const manyTerms = Array.from({ length: 80 }, (_, index) => `term${index}`).join(" ");
    expect(toTsQuery(manyTerms).split(" OR ")).toHaveLength(64);
    expect(toRealArrayLiteral([0.5, -1])).toBe("{0.5,-1}");
    expect(parseRealArray("{0.5,-1}")).toEqual([0.5, -1]);
    expect(parseRealArray([0.5, -1])).toEqual([0.5, -1]);
  });

  it("fails closed on empty audience lists and never emits ::vector(N) in node lexical SQL", () => {
    expect(render(visibilityFilter([], "2026-12-17")).sql).toBe("false");
    const lexOnly = render(lexicalCandidatesSql(input));
    expect(lexOnly.sql).not.toContain("::vector");
    expect(lexOnly.sql).toContain("d.audience in (");
    expect(lexOnly.sql).toContain("d.status = 'published'");
  });
});

describe("postgres store", () => {
  const document: KbDocument = {
    id: "refund-policy",
    title: "Refund Policy",
    owner: "finance-team",
    audience: "public",
    lang: "en",
    effectiveDate: "2026-11-01",
    reviewDate: "2027-05-01",
    expiryDate: null,
    sourcePath: "refund-policy.md",
    contentHash: "doc-hash",
  };
  const chunk: KbChunk = {
    id: "refund-policy:0:abc",
    documentId: "refund-policy",
    ordinal: 0,
    section: "Eligibility",
    text: "Within 14 days.",
    tokenCount: 4,
    contentHash: "chunk-hash",
    embeddingModel: "fake-embedding-v1",
    embedding: [0.6, 0.8],
  };

  it("publishes a revision inside one transaction", async () => {
    const statements: string[] = [];
    let inTransaction = false;
    const executor: SqlExecutor = {
      async execute(query) {
        const { sql: text } = render(query);
        statements.push(`${inTransaction ? "tx" : "auto"}: ${text.replace(/\s+/g, " ").trim()}`);
        return text.includes("returning id, revision") ? [{ id: "uuid-1", revision: 3 }] : [];
      },
      async transaction(fn) {
        inTransaction = true;
        try {
          return await fn(executor);
        } finally {
          inTransaction = false;
        }
      },
    };
    const store = createPostgresKnowledgeStore({
      db: executor,
      dimensions: 2,
      vectorSearch: "pgvector",
    });
    const { revision } = await store.publishDocument({ document, chunks: [chunk] });
    expect(revision).toBe(3);
    expect(statements).toHaveLength(3);
    expect(statements.every((statement) => statement.startsWith("tx: "))).toBe(true);
    expect(statements[0]).toContain("on conflict (doc_key) do update");
    expect(statements[1]).toContain("delete from app.kb_chunks where document_id");
    expect(statements[2]).toContain("::real[]");
  });

  it("fuses lexical rows from SQL with Node-side cosine in node mode", async () => {
    const executor: SqlExecutor = {
      async execute(query) {
        const text = render(query).sql.replace(/\s+/g, " ");
        if (text.includes("count(*)")) return [{ n: "2", revisions: "2", updated: "t" }];
        if (text.includes("websearch_to_tsquery")) return [{ id: "c", rank: 1 }];
        if (text.includes("c.id::text in")) {
          expect(render(query).params).toEqual(["c", "a", "public", input.asOf, input.asOf]);
          return ["a", "c"].map((id) => ({
            document_id: `doc-${id}`,
            chunk_id: id,
            title: "T",
            section: "S",
            content: id,
          }));
        }
        if (text.includes("c.embedding is not null")) {
          expect(text).toContain("d.status = 'published'");
          return [
            {
              id: "expired",
              audience: "public",
              effective_date: "2026-01-01",
              expiry_date: input.asOf,
              embedding_model: "m",
              embedding: [1, 0],
            },
            {
              id: "future",
              audience: "public",
              effective_date: "2027-01-01",
              expiry_date: null,
              embedding_model: "m",
              embedding: [1, 0],
            },
            {
              id: "a",
              audience: "public",
              effective_date: "2026-01-01",
              expiry_date: null,
              embedding_model: "m",
              embedding: [1, 0],
            },
            {
              id: "b",
              audience: "staff",
              effective_date: "2026-01-01",
              expiry_date: null,
              embedding_model: "m",
              embedding: [0.6, 0.8],
            },
            {
              id: "c",
              audience: "public",
              effective_date: "2026-01-01",
              expiry_date: null,
              embedding_model: "m",
              embedding: [0.8, 0.6],
            },
          ];
        }
        throw new Error(`unexpected query: ${text}`);
      },
      transaction: (fn) => fn(executor),
    };
    const store = createPostgresKnowledgeStore({
      db: executor,
      dimensions: 2,
      vectorSearch: "node",
    });
    const hits = await store.search({ ...input, embedding: [1, 0], embeddingModel: "m" });
    // "c" is in both lists (vector rank 2, lexical rank 1); staff chunk "b" is never a candidate.
    expect(hits.map((hit) => hit.chunkId)).toEqual(["c", "a"]);
  });

  it.each([false, true])(
    "checks extension availability before casting (installed = %s)",
    async (installed) => {
      const queries: string[] = [];
      const executor: SqlExecutor = {
        async execute(query) {
          const { sql: text, params } = render(query);
          queries.push(text);
          if (text.includes("pg_catalog.pg_extension")) return installed ? [{ present: 1 }] : [];
          if (text.includes("websearch_to_tsquery")) {
            expect(text).not.toContain("untrusted");
            expect(params).toContain('"untrusted" OR "or" OR "refund"');
          }
          return [];
        },
        transaction: (fn) => fn(executor),
      };
      const store = createPostgresKnowledgeStore({
        db: executor,
        dimensions: 2,
        vectorSearch: "pgvector",
      });
      await store.search({ ...input, text: "untrusted') | ! or / refund * :?" });
      expect(queries[0]).toContain("pg_catalog.pg_extension");
      expect(queries.some((q) => q.includes("::vector(2)"))).toBe(installed);
      expect(queries.some((q) => q.includes("websearch_to_tsquery"))).toBe(true);
    },
  );

  it("rejects mismatched chunk ownership before a replacement", async () => {
    const store = createPostgresKnowledgeStore({
      db: {} as SqlExecutor,
      dimensions: 2,
      vectorSearch: "node",
    });
    await expect(
      store.publishDocument({ document, chunks: [{ ...chunk, documentId: "staff-doc" }] }),
    ).rejects.toThrow("does not belong");
  });

  it("rejects invalid dimensions", () => {
    const executor = {} as SqlExecutor;
    expect(() =>
      createPostgresKnowledgeStore({ db: executor, dimensions: 0, vectorSearch: "pgvector" }),
    ).toThrow();
  });

  it("rejects mismatched query embedding dimensions before running SQL", async () => {
    const store = createPostgresKnowledgeStore({
      db: {
        async execute() {
          throw new Error("should not execute SQL");
        },
        transaction: (fn) => fn({} as SqlExecutor),
      },
      dimensions: 768,
      vectorSearch: "pgvector",
    });
    await expect(store.search({ ...input, embedding: [1, 0] })).rejects.toThrow("expected 768");
  });

  it("invalidates node vector cache on publish and supports merged sections in getSection", async () => {
    let stampCount = 0;
    const queries: string[] = [];
    const executor: SqlExecutor = {
      async execute(query) {
        const { sql: text } = render(query);
        queries.push(text.replace(/\s+/g, " ").trim());
        if (text.includes("count(*)")) {
          stampCount++;
          return [{ n: "1", revisions: "1", updated: "t" }];
        }
        if (text.includes("websearch_to_tsquery")) return [];
        if (text.includes("c.embedding is not null")) return [];
        if (text.includes("returning id, revision")) return [{ id: "uuid-1", revision: 2 }];
        if (text.includes("c.section, c.content")) {
          return [
            {
              title: "Refund Policy",
              ordinal: 0,
              section: "Eligibility + Refund amounts",
              content: "Refund table text.",
            },
          ];
        }
        return [];
      },
      transaction: (fn) => fn(executor),
    };
    const store = createPostgresKnowledgeStore({
      db: executor,
      dimensions: 2,
      vectorSearch: "node",
    });

    await store.search({ ...input, embedding: [1, 0], embeddingModel: "m" });
    await store.search({ ...input, embedding: [1, 0], embeddingModel: "m" });
    // Cached after first load, then invalidated by publishDocument even if the stamp matches.
    await store.publishDocument({ document, chunks: [chunk] });
    await store.search({ ...input, embedding: [1, 0], embeddingModel: "m" });
    expect(stampCount).toBe(3);
    expect(queries.filter((q) => q.includes("c.embedding is not null"))).toHaveLength(2);
    expect(queries.every((q) => !q.includes("::vector"))).toBe(true);

    const sec = await store.getSection({
      documentId: "refund-policy",
      section: "Refund amounts",
      audiences: ["public"],
      asOf: "2026-12-17",
    });
    expect(sec).toEqual({
      title: "Refund Policy",
      chunks: [
        {
          ordinal: 0,
          section: "Eligibility + Refund amounts",
          text: "Refund table text.",
        },
      ],
    });
  });
});
