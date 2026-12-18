import { createDb, type DbClient, runMigrations, sourceMigrationsFolder } from "@keel/db";
import { startTestPostgres, type TestPostgres } from "@keel/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApiApp } from "../src/roles/api/app.js";

// Real PostgreSQL 18 + pgvector: TEST_DATABASE_URL in CI, otherwise Testcontainers.
describe("api role against real Postgres", () => {
  let pg: TestPostgres;
  let db: DbClient;

  beforeAll(async () => {
    pg = await startTestPostgres();
    await runMigrations(pg.url, sourceMigrationsFolder);
    db = createDb(pg.url, { max: 2 });
  }, 180_000);

  afterAll(async () => {
    await db?.close();
    await pg?.stop();
  });

  it("GET /healthz returns 200 with db ok", async () => {
    const app = createApiApp({ db, release: "test", isReady: () => true });
    const response = await app.request("/healthz");
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ status: "ok", db: "ok", release: "test" });
  });

  it("applies the schema: app and sis tables, pgvector index, generated tsvector", async () => {
    const tables = await db.sql<{ name: string }[]>`
      select table_schema || '.' || table_name as name from information_schema.tables
      where table_schema in ('app', 'sis') order by 1`;
    expect(tables.map((t) => t.name)).toEqual(
      expect.arrayContaining([
        "app.inbox_events",
        "app.status_events",
        "app.outbox_messages",
        "app.suppressions",
        "app.conversation_controls",
        "app.pending_actions",
        "app.cost_entries",
        "app.kb_documents",
        "app.kb_chunks",
        "app.runtime_flags",
        "app.usage_counters",
        "app.ingest_jobs",
        "sis.students",
        "sis.guardians",
        "sis.courses",
        "sis.sessions",
        "sis.attendance",
        "sis.bookings",
        "sis.consents",
      ]),
    );

    const [index] = await db.sql<{ indexdef: string }[]>`
      select indexdef from pg_indexes where indexname = 'kb_chunks_embedding_hnsw_idx'`;
    expect(index?.indexdef).toContain("hnsw");

    const [doc] = await db.sql<{ id: string }[]>`
      insert into app.kb_documents (doc_key, path, title, content_hash, effective_date)
      values ('faq-jadwal', 'faq/jadwal.md', 'Jadwal kelas', 'h1', '2026-12-01') returning id`;
    const embedding = Array.from({ length: 768 }, (_, i) => (i === 0 ? 1 : 0));
    await db.sql`
      insert into app.kb_chunks (document_id, ordinal, section, content, embedding, embedding_model)
      values (${doc?.id ?? ""}, 0, 'Jadwal', 'Kelas Python dimulai setiap Senin',
              ${embedding}::real[], 'test-embedding')`;
    const [hit] = await db.sql<{ section: string }[]>`
      select section from app.kb_chunks
      where content_tsv @@ plainto_tsquery('simple', 'python senin')
      order by (embedding::vector(768)) <=> ${`[${embedding.join(",")}]`}::vector(768) limit 1`;
    expect(hit?.section).toBe("Jadwal");
  });

  it("deduplicates inbox events per chat, so equal Telegram message ids in two chats both land", async () => {
    const insert = (chatId: string) => db.sql`
      insert into app.inbox_events
        (channel, account_id, event_key, chat_id, conversation_id, provider_message_id, sender_id, dispatch_state)
      values ('telegram', 'bot', ${`${chatId}:42`}, ${chatId}, ${`telegram:${chatId}`}, '42', ${chatId}, 'dispatched')
      on conflict do nothing returning id`;
    expect(await insert("1001")).toHaveLength(1);
    expect(await insert("1002")).toHaveLength(1);
    expect(await insert("1001")).toHaveLength(0);
  });

  it("GET /healthz returns 503 when the database is unreachable", async () => {
    const broken = createDb("postgres://keel:wrong@127.0.0.1:1/none", { max: 1 });
    try {
      const app = createApiApp({
        db: broken,
        release: "test",
        isReady: () => true,
        dbTimeoutMs: 1500,
      });
      const response = await app.request("/healthz");
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ status: "degraded", db: "error" });
    } finally {
      await broken.close();
    }
  }, 20_000);
});
