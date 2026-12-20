import { fileURLToPath } from "node:url";
import { createDb, type DbClient, runMigrations, schema, sourceMigrationsFolder } from "@keel/db";
import { startTestPostgres, type TestPostgres } from "@keel/testing";
import { SMALL_COHORT_SEED } from "@keel/testing/fixtures";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createIngestEmbedder,
  generateCohort,
  loadConfig,
  parseSeedInput,
  runIngest,
  runSeed,
  type SeedReport,
  seedUuid,
  writeCohort,
} from "../src/commands/index.js";

const KB_DIR = fileURLToPath(new URL("../../../examples/demo-academy/kb", import.meta.url));
const input = parseSeedInput(SMALL_COHORT_SEED);
const expected = generateCohort(input);

function totals(report: SeedReport) {
  const { pruned: _pruned, ...tables } = report.tables;
  return Object.values(tables).reduce(
    (acc, t) => ({ inserted: acc.inserted + t.inserted, updated: acc.updated + t.updated }),
    { inserted: 0, updated: 0 },
  );
}

// Real PostgreSQL 18 + pgvector: TEST_DATABASE_URL in CI, otherwise Testcontainers.
describe("seed and ingest against real Postgres", { timeout: 30_000 }, () => {
  let pg: TestPostgres;
  let client: DbClient;

  beforeAll(async () => {
    pg = await startTestPostgres();
    await runMigrations(pg.url, sourceMigrationsFolder);
    client = createDb(pg.url, { max: 2 });
  }, 180_000);

  afterAll(async () => {
    await client?.close();
    await pg?.stop();
  });

  // Each test owns a fresh cohort in the scratch database, including single-test runs.
  beforeEach(async () => {
    await client.sql`truncate sis.courses, sis.students, sis.consents, sis.leads, app.suppressions, sis.seed_ownership cascade`;
  });

  const count = async (table: string) =>
    Number((await client.sql.unsafe(`select count(*)::int as n from ${table}`))[0]?.n);

  it("inserts every generated row on the first run", async () => {
    const report = await runSeed({ db: client.db, input });
    expect(report.tables.students.inserted).toBe(expected.rows.students.length);
    expect(await count("sis.students")).toBe(expected.rows.students.length);
    expect(await count("sis.guardians")).toBe(expected.rows.guardians.length);
    expect(await count("sis.courses")).toBe(expected.rows.courses.length);
    expect(await count("sis.sessions")).toBe(expected.rows.sessions.length);
    expect(await count("sis.bookings")).toBe(expected.rows.bookings.length);
    expect(await count("sis.attendance")).toBe(expected.rows.attendance.length);
    expect(await count("sis.consents")).toBe(expected.rows.consents.length);
    expect(await count("app.suppressions")).toBe(expected.rows.suppressions.length);
  });

  it("is idempotent: a second run writes nothing and leaves identical data", async () => {
    await runSeed({ db: client.db, input });
    const snapshot = async () =>
      client.sql`select *, xmin::text as version from sis.seed_ownership order by table_name, row_id`;
    const before = await snapshot();
    const report = await runSeed({ db: client.db, input });
    expect(totals(report)).toEqual({ inserted: 0, updated: 0 });
    expect(report.tables.students.unchanged).toBe(expected.rows.students.length);
    expect(await snapshot()).toEqual(before);
    expect(await count("sis.students")).toBe(expected.rows.students.length);
  });

  it("needs the migrated ownership table and never creates schema itself", async () => {
    await client.sql`alter table sis.seed_ownership rename to seed_ownership_moved`;
    try {
      await expect(runSeed({ db: client.db, input })).rejects.toThrow(
        /run the database migrations first/,
      );
      expect(await count("sis.students")).toBe(0);
      const [table] = await client.sql`select to_regclass('sis.seed_ownership') as t`;
      expect(table?.t).toBeNull();
    } finally {
      await client.sql`alter table sis.seed_ownership_moved rename to seed_ownership`;
    }
  });

  it("stores adult contact verification and session platforms", async () => {
    await runSeed({ db: client.db, input });
    const [verified] = await client.sql<{ adults: number; minors: number }[]>`
      select count(*) filter (where is_adult and contact_verified_at is not null)::int as adults,
             count(*) filter (where not is_adult and contact_verified_at is not null)::int as minors
      from sis.students`;
    const expectedAdults = expected.profiles.filter((p) => !p.isMinor && p.contactVerified).length;
    expect(verified).toEqual({ adults: expectedAdults, minors: 0 });
  });

  it("rejects contact overrides before any writes", async () => {
    const { rows } = generateCohort(input);
    const guardian = rows.guardians[0];
    if (!guardian) throw new Error("missing guardian");
    guardian.telegramChatId = "@demo";
    await expect(writeCohort(client.db, rows, { prune: true })).rejects.toThrow(
      "invalid synthetic contact",
    );
    expect(await count("sis.students")).toBe(0);
  });

  it("rejects a suppression ID collision that would silently skip a different chat", async () => {
    const rows = generateCohort(input).rows;
    const suppression = rows.suppressions[0];
    if (!suppression) throw new Error("expected an opt-out");
    await client.sql`insert into app.suppressions (id,channel,chat_id,reason,source)
      values (${suppression.id},'telegram','synth_learner_9999','opt_out','staff')`;
    await expect(writeCohort(client.db, rows)).rejects.toThrow();
    expect(await count("sis.students")).toBe(0);
    expect(await count("app.suppressions")).toBe(1);
  });

  it("rejects mismatched lead contacts, missing opt-outs and unowned or edited leads", async () => {
    const options = {
      ...input,
      config: {
        ...input.config,
        sales_leads: {
          total_leads: 3,
          followup_window_hours: 24,
          booked_without_followup_ratio: 0,
          lead_consent_ratio: 1,
          lead_opted_out_ratio: 1,
        },
      },
    };
    const rows = generateCohort(options).rows;
    const lead = rows.leads[0];
    if (!lead) throw new Error("missing lead");
    const changed = structuredClone(rows);
    changed.leads[0] = { ...lead, channel: "telegram", chatId: "synth_learner_0001" };
    await expect(writeCohort(client.db, changed)).rejects.toThrow("invalid synthetic lead");
    await expect(writeCohort(client.db, { ...rows, suppressions: [] })).rejects.toThrow(
      "invalid synthetic lead",
    );
    await writeCohort(client.db, rows);
    await client.sql`update sis.leads set booked_at=now() where id=${lead.id}`;
    await expect(writeCohort(client.db, rows)).rejects.toThrow(/seed conflict in leads/);
    await client.sql`delete from sis.seed_ownership where table_name='leads' and row_id=${lead.id}`;
    await expect(writeCohort(client.db, rows)).rejects.toThrow(/seed conflict in leads/);
    await writeCohort(client.db, { ...rows, leads: [], suppressions: [] }, { prune: true });
    expect(
      await client.sql`select id from app.suppressions where channel=${lead.channel} and chat_id=${lead.chatId}`,
    ).toHaveLength(1);
  });

  it("recreates identical database rows across clean loads of the full seed", async () => {
    const dir = fileURLToPath(new URL("../../../examples/demo-academy/seed", import.meta.url));
    const options = { db: client.db, dir, referenceDate: "2028-03-01" };
    const snapshot = async () =>
      client.sql`select table_name, count(*)::int as n, md5(string_agg(encode(row_hash,'hex'),'' order by row_id)) as digest from sis.seed_ownership group by table_name order by table_name`;
    await runSeed(options);
    const first = await snapshot();
    // Eight cohort tables plus the 60 sales leads of the demo config.
    expect(first).toHaveLength(9);
    expect(first.find((row) => row.table_name === "leads")?.n).toBe(60);
    expect(totals(await runSeed({ ...options, prune: true }))).toEqual({ inserted: 0, updated: 0 });
    await client.sql`truncate sis.courses, sis.students, sis.consents, sis.leads, app.suppressions, sis.seed_ownership cascade`;
    await runSeed(options);
    expect(await snapshot()).toEqual(first);
  });

  it("rejects edited rows and rolls back earlier changes and pruning", async () => {
    await runSeed({ db: client.db, input });
    const target = expected.rows.students[0];
    if (!target) throw new Error("empty cohort");
    await client.db
      .update(schema.students)
      .set({ fullName: "Demo Operator Edit" })
      .where(eq(schema.students.id, target.id));
    const shifted = generateCohort(input, { referenceDate: "2027-03-01" });
    shifted.rows.attendance = [];
    await expect(writeCohort(client.db, shifted.rows, { prune: true })).rejects.toThrow(
      /seed conflict in students/,
    );
    expect(await count("sis.attendance")).toBe(expected.rows.attendance.length);
    const [student] = await client.db
      .select()
      .from(schema.students)
      .where(eq(schema.students.id, target.id));
    expect(student?.fullName).toBe("Demo Operator Edit");
    const first = expected.rows.sessions[0];
    if (!first) throw new Error("empty sessions");
    const [session] = await client.db
      .select()
      .from(schema.sessions)
      .where(eq(schema.sessions.id, first.id));
    expect(session?.startsAt).toEqual(first.startsAt);
  });

  it("never adopts an existing ID, even with identical generated contents", async () => {
    const target = expected.rows.students[0];
    if (!target) throw new Error("empty cohort");
    await client.db.insert(schema.students).values(target);
    await expect(runSeed({ db: client.db, input })).rejects.toThrow(/seed conflict/);
    expect(await count("sis.sessions")).toBe(0);
    expect(await count("sis.students")).toBe(1);
  });

  it("keeps operator records, edited contacts and parents with non-seed children", async () => {
    await runSeed({ db: client.db, input });
    const [one, two, three] = expected.rows.students;
    const session = expected.rows.sessions[0];
    if (!one || !two || !three || !session) throw new Error("empty cohort");
    const staffSession = { ...session, id: seedUuid("staff-session"), tutorName: "Demo Staff" };
    await client.db.insert(schema.sessions).values(staffSession);
    await client.db
      .insert(schema.students)
      .values({ ...one, id: seedUuid("staff-student"), externalRef: "demo-stu-9999" });
    await client.db
      .insert(schema.bookings)
      .values({ studentId: one.id, sessionId: staffSession.id });
    await client.db
      .insert(schema.guardians)
      .values({ studentId: two.id, fullName: "Demo Staff", relationship: "parent" });
    await client.db
      .update(schema.students)
      .set({ telegramChatId: "operator-managed" })
      .where(eq(schema.students.id, three.id));
    await client.db.insert(schema.suppressions).values({
      channel: "telegram",
      chatId: "synth_learner_9999",
      reason: "opt_out",
      source: "synthetic_seed",
    });
    await client.db.insert(schema.consents).values({
      subjectId: one.id,
      subjectType: "student",
      purpose: "service_messages",
      channel: "telegram",
      source: "staff",
    });
    const empty = generateCohort(input).rows;
    for (const rows of Object.values(empty)) rows.length = 0;
    const untouched = await writeCohort(client.db, empty);
    expect(untouched.pruned).toEqual({});
    expect(await count("sis.students")).toBe(41);
    await writeCohort(client.db, empty, { prune: true });
    expect(await count("sis.students")).toBe(4);
    for (const table of [
      "sis.guardians",
      "sis.bookings",
      "sis.sessions",
      "sis.courses",
      "sis.consents",
      "app.suppressions",
    ])
      expect(await count(table), table).toBe(1);
    expect(await count("sis.attendance")).toBe(0);
  });

  it("satisfies the database constraints for minors and guardians", async () => {
    await runSeed({ db: client.db, input });
    const orphans = await client.db.execute(sql`
      select s.id from sis.students s
      left join sis.guardians g on g.student_id = s.id and g.deleted_at is null
      where not s.is_adult group by s.id having count(g.id) = 0`);
    expect(orphans).toHaveLength(0);
  });

  it("prunes seeded rows that a smaller cohort no longer defines", async () => {
    await runSeed({ db: client.db, input });
    const smaller = {
      ...input,
      config: { ...input.config, cohort: { ...input.config.cohort, total_students: 30 } },
    };
    const report = await runSeed({ db: client.db, input: smaller, prune: true });
    expect(report.tables.pruned.students).toBeGreaterThan(0);
    expect(await count("sis.students")).toBe(30);
    // Back to the full fixture for the remaining tests.
    await runSeed({ db: client.db, input, prune: true });
    expect(await count("sis.students")).toBe(expected.rows.students.length);
  });

  it("selects the configured embedding route without making a request", () => {
    const config = loadConfig({
      DATABASE_URL: pg.url,
      NODE_ENV: "test",
      LLM_ALLOW_TRAINING_PROVIDERS: "true",
    });
    const override = { ...config, LLM_EMBEDDING_MODEL: `${config.LLM_EMBEDDING_MODEL}-test` };
    expect(createIngestEmbedder(override).model.endsWith(override.LLM_EMBEDDING_MODEL)).toBe(true);
    expect(createIngestEmbedder(config, { fake: true }).model).toMatch(/^fake:/);
  });

  it("ingests the Demo Academy knowledge base and skips unchanged documents on re-run", async () => {
    const config = loadConfig({ DATABASE_URL: pg.url, NODE_ENV: "test" });
    const embedder = createIngestEmbedder(config, { fake: true });
    const options = {
      db: client.db,
      embedder,
      dir: KB_DIR,
      clock: { now: () => new Date("2026-12-17T03:00:00Z") },
    };
    const first = await runIngest(options);
    if (!first.ok) throw new Error(JSON.stringify(first.error));
    expect(first.value.published.length).toBeGreaterThan(0);
    expect(first.value.chunksEmbedded).toBeGreaterThan(0);
    expect(await count("app.kb_documents")).toBe(first.value.published.length);

    const snapshot = async () =>
      client.sql`select doc_key, audience, revision, content_hash from app.kb_documents order by doc_key`;
    const before = await snapshot();
    expect(first.value.skipped).toContainEqual(
      expect.objectContaining({ reason: "draft", documentId: "kb-draft-promo-annual-2027" }),
    );
    expect(before.some((row) => row.doc_key === "kb-draft-promo-annual-2027")).toBe(false);
    expect(before).toContainEqual(
      expect.objectContaining({ doc_key: "kb-staff-handoff-sop", audience: "staff", revision: 1 }),
    );
    const second = await runIngest(options);
    if (!second.ok) throw new Error(JSON.stringify(second.error));
    expect(second.value.published).toHaveLength(0);
    expect(second.value.chunksEmbedded).toBe(0);
    expect(second.value.unchanged.length).toBe(first.value.published.length);
    expect(await snapshot()).toEqual(before);
    const replacement = { ...embedder, model: `${embedder.model}-changed` };
    const changed = await runIngest({ ...options, embedder: replacement });
    if (!changed.ok) throw new Error("re-ingest failed");
    expect(changed.value.chunksEmbedded).toBe(first.value.chunksEmbedded);
    const after = await snapshot();
    expect(after).toHaveLength(before.length);
    for (const [i, row] of after.entries()) {
      expect(row.doc_key).toBe(before[i]?.doc_key);
      expect(row.revision).toBe(2);
      expect(row.content_hash).not.toBe(before[i]?.content_hash);
    }
    const invalid = await client.sql`select count(*)::int as n from app.kb_chunks
      where embedding_model <> ${replacement.model} or cardinality(embedding) <> 768
        or abs((select sum(v*v) from unnest(embedding) v)-1)>0.0001`;
    expect(invalid[0]?.n).toBe(0);
  });
});
