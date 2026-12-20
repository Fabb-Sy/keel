import { randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestPostgres, type TestPostgres } from "@keel/testing";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations, sourceMigrationsFolder } from "../src/migrate.js";

/** A copy of the migrations folder that stops before 0002, as an older release shipped it. */
function migrationsBefore0002(): string {
  const dir = mkdtempSync(join(tmpdir(), "keel-migrations-"));
  cpSync(sourceMigrationsFolder, dir, { recursive: true });
  const journalPath = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
    entries: { tag: string }[];
  };
  journal.entries = journal.entries.filter((entry) => entry.tag < "0002");
  writeFileSync(journalPath, JSON.stringify(journal));
  return dir;
}

const fingerprint = (alias: string, without?: string) =>
  `sha256(convert_to((to_jsonb(${alias}.*)${without ? ` - '${without}'` : ""})::text, 'UTF8'))`;

describe("migration 0002 on a database seeded by an older release", () => {
  let pg: TestPostgres;
  let sql: postgres.Sql;
  let legacyDir: string;
  const course = randomUUID();
  const session = randomUUID();
  const owned = randomUUID();
  const edited = randomUUID();

  beforeAll(async () => {
    pg = await startTestPostgres();
    legacyDir = migrationsBefore0002();
    await runMigrations(pg.url, legacyDir);
    sql = postgres(pg.url, { max: 1, onnotice: () => {} });
    // Exactly what the old seed writer bootstrapped, then two seeded students and a session.
    await sql`create table if not exists sis.seed_ownership (
      table_name text not null, row_id uuid not null, row_hash bytea not null,
      primary key (table_name, row_id))`;
    await sql`insert into sis.courses (id, code, title, price_idr, session_count)
      values (${course}, 'MIG-101', 'Demo Course', 500000, 8)`;
    await sql`insert into sis.sessions (id, course_id, starts_at, ends_at)
      values (${session}, ${course}, '2027-01-01T10:00:00Z', '2027-01-01T11:30:00Z')`;
    await sql`insert into sis.students (id, full_name, is_adult) values
      (${owned}, 'Demo Student 0001', true), (${edited}, 'Demo Student 0002', true)`;
    await sql.begin(async (tx) => {
      await tx`set local time zone 'UTC'`;
      await tx.unsafe(`insert into sis.seed_ownership (table_name, row_id, row_hash)
        select 'students', t.id, ${fingerprint("t")} from sis.students t
        union all select 'sessions', t.id, ${fingerprint("t")} from sis.sessions t`);
    });
    // An operator edit after seeding: its digest no longer matches.
    await sql`update sis.students set full_name = 'Demo Operator Edit' where id = ${edited}`;
    // Simulate the old release holding a read lock. The whole migration must roll back
    // promptly and be retryable, including the newly created leads table.
    await sql.begin(async (tx) => {
      await tx`select id from sis.students limit 1`;
      await expect(runMigrations(pg.url, sourceMigrationsFolder)).rejects.toMatchObject({
        cause: { code: "55P03" },
      });
      expect((await tx`select to_regclass('sis.leads') as leads`)[0]?.leads).toBeNull();
    });
    const files = () => sql`select relname, relfilenode from pg_class
      where oid in ('sis.sessions'::regclass,'sis.students'::regclass) order by relname`;
    const before = await files();
    await runMigrations(pg.url, sourceMigrationsFolder);
    expect(await files()).toEqual(before);
  }, 180_000);

  afterAll(async () => {
    await sql?.end({ timeout: 5 });
    await pg?.stop();
    if (legacyDir) rmSync(legacyDir, { recursive: true, force: true });
  }, 60_000);

  it("adopts the bootstrapped table, adds the columns and keeps ownership semantics", async () => {
    // Idempotent: running again applies nothing and fails nothing.
    await runMigrations(pg.url, sourceMigrationsFolder);

    const columns = await sql<{ table_name: string; column_name: string }[]>`
      select table_name, column_name from information_schema.columns
      where table_schema = 'sis' and column_name in ('contact_verified_at', 'platform')
      order by table_name`;
    expect(columns.map((c) => `${c.table_name}.${c.column_name}`)).toEqual([
      "sessions.platform",
      "students.contact_verified_at",
    ]);
    expect((await sql`select to_regclass('sis.leads') is not null as present`)[0]?.present).toBe(
      true,
    );

    const matches = await sql.begin(async (tx) => {
      await tx`set local time zone 'UTC'`;
      return tx.unsafe<{ row_id: string; matches: boolean }[]>(`
        select o.row_id, o.row_hash = ${fingerprint("t")} as matches
        from sis.seed_ownership o join sis.students t on t.id = o.row_id
        where o.table_name = 'students'
        union all
        select o.row_id, o.row_hash = ${fingerprint("t")}
        from sis.seed_ownership o join sis.sessions t on t.id = o.row_id
        where o.table_name = 'sessions'`);
    });
    const byId = Object.fromEntries(matches.map((row) => [row.row_id, row.matches]));
    expect(byId).toEqual({ [owned]: true, [session]: true, [edited]: false });
  });

  it("replays the SQL without adopting edits to either newly added column", async () => {
    await sql.begin(async (tx) => {
      await tx`set local time zone 'UTC'`;
      // Simulate a partial expansion with legacy ownership and operator-supplied new values.
      await tx.unsafe(
        `update sis.seed_ownership o set row_hash = ${fingerprint("s", "contact_verified_at")}
        from sis.students s where s.id = o.row_id and o.table_name = 'students' and s.id = $1`,
        [owned],
      );
      await tx.unsafe(`update sis.seed_ownership o set row_hash = ${fingerprint("s", "platform")}
        from sis.sessions s where s.id = o.row_id and o.table_name = 'sessions'`);
      await tx`update sis.students set contact_verified_at = now() where id = ${owned}`;
      await tx`update sis.sessions set platform = 'google_meet' where id = ${session}`;
      const readHashes = () => tx`select row_id, row_hash from sis.seed_ownership order by row_id`;
      const before = await readHashes();
      const migration = readFileSync(
        join(sourceMigrationsFolder, "0002_agent_integration.sql"),
        "utf8",
      );
      for (const statement of migration.split("--> statement-breakpoint"))
        await tx.unsafe(statement);
      expect(await readHashes()).toEqual(before);
    });
  });

  it("rejects an invalid platform", async () => {
    await expect(
      sql`update sis.sessions set platform = 'skype' where id = ${session}`,
    ).rejects.toThrow(/sessions_platform_check/);
  });
});
