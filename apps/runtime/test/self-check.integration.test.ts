import { DBOS } from "@dbos-inc/dbos-sdk";
import { parseConfig } from "@keel/config";
import { runMigrations, sourceMigrationsFolder } from "@keel/db";
import { startTestPostgres, type TestPostgres } from "@keel/testing";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runSelfCheck } from "../src/self-check.js";

const configFor = (url: string) => {
  const parsed = parseConfig({ DATABASE_URL: url, KEEL_RELEASE: "self-check-test" });
  if (!parsed.ok) throw parsed.error;
  return parsed.value;
};

describe("--self-check (QA #33): plain reads only, never a DBOS executor", () => {
  let pg: TestPostgres;

  beforeAll(async () => {
    pg = await startTestPostgres();
  }, 180_000);

  afterAll(async () => {
    await pg?.stop();
  });

  it("reports pending migrations on a fresh database without failing", async () => {
    const report = await runSelfCheck({
      config: configFor(pg.url),
      migrationsFolder: sourceMigrationsFolder,
    });
    expect(report.ok).toBe(true);
    expect(report.checks.find((c) => c.name === "migrations")).toMatchObject({
      status: "warn",
      detail: { applied: 0 },
    });
  });

  it("passes after migrations and creates no DBOS schema or workflow rows", async () => {
    await runMigrations(pg.url, sourceMigrationsFolder);
    const report = await runSelfCheck({
      config: configFor(pg.url),
      migrationsFolder: sourceMigrationsFolder,
    });
    expect(report.ok).toBe(true);
    const byName = Object.fromEntries(report.checks.map((c) => [c.name, c]));
    expect(byName.migrations).toMatchObject({ status: "ok", detail: { pending: 0 } });
    expect(byName.vector_backend).toMatchObject({ status: "ok", detail: { backend: "pgvector" } });
    expect(byName.dbos).toMatchObject({ status: "ok", detail: { initialized: false } });
    expect(byName.runtime_flags?.detail?.outboundFlag).toBe("off");

    const sql = postgres(pg.url, { max: 1, onnotice: () => {} });
    try {
      const [row] = await sql<{ exists: boolean }[]>`
        select to_regclass('dbos.workflow_status') is not null as exists`;
      expect(row?.exists).toBe(false);
    } finally {
      await sql.end();
    }
  }, 30_000);

  it("leaves an existing workflow table untouched and never launches DBOS", async () => {
    const sql = postgres(pg.url, { max: 1, onnotice: () => {} });
    const launch = vi.spyOn(DBOS, "launch").mockRejectedValue(new Error("unexpected executor"));
    try {
      await sql`create schema dbos`;
      await sql`create table dbos.workflow_status(status text)`;
      await sql`create table dbos.dbos_migrations(version bigint)`;
      await sql`insert into dbos.dbos_migrations values (142)`;
      await sql`insert into dbos.workflow_status values ('ENQUEUED'), ('PENDING'), ('DELAYED'), ('SUCCESS')`;
      const report = await runSelfCheck({
        config: configFor(pg.url),
        migrationsFolder: sourceMigrationsFolder,
      });
      expect(launch).not.toHaveBeenCalled();
      expect(report.checks.find((item) => item.name === "dbos")?.detail).toMatchObject({
        active: 3,
        version: "142",
      });
      expect(await sql`select * from dbos.workflow_status`).toHaveLength(4);
    } finally {
      launch.mockRestore();
      await sql.end();
    }
  });

  it("fails with an error code, not an error message, when the database is unreachable", async () => {
    const report = await runSelfCheck({
      config: configFor("postgres://keel:secret-password@127.0.0.1:1/none"),
      migrationsFolder: sourceMigrationsFolder,
    });
    expect(report.ok).toBe(false);
    expect(report.checks.find((c) => c.name === "database")).toMatchObject({
      status: "fail",
      detail: { code: expect.stringMatching(/^(ECONNREFUSED|CONNECT_TIMEOUT)$/) },
    });
    expect(JSON.stringify(report)).not.toContain("secret-password");
  }, 30_000);
});
