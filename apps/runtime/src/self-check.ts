import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "@keel/config";
import postgres from "postgres";
import { z } from "zod";

export type CheckStatus = "ok" | "warn" | "fail" | "skipped";

export interface CheckResult {
  name: string;
  status: CheckStatus;
  /** Static or numeric details only: never connection strings, secrets or error messages. */
  detail?: Record<string, string | number | boolean | null>;
}

export interface SelfCheckReport {
  ok: boolean;
  release: string;
  checks: CheckResult[];
}

const journalSchema = z.object({
  entries: z.array(z.object({ tag: z.string(), when: z.number() })),
});

/** Error code of a failed database call (`ECONNREFUSED`, SQLSTATE `28P01`, ...), never its text. */
function errorCode(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const code = (error as { code?: unknown }).code;
    if (
      typeof code === "string" &&
      /^(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|CONNECT_TIMEOUT|08001|08006|28P01|28000|3D000|57P03)$/.test(
        code,
      )
    )
      return code;
  }
  return "unknown_error";
}

/**
 * Pre-deploy self-check (RND 3.11 gate 3, QA #33). Uses one plain `postgres` connection and only
 * reads: it never calls `DBOS.launch()`, so it starts no second executor, dequeues nothing and
 * creates no `dbos.workflow_status` rows while the old release keeps serving. It makes no model
 * calls; the provider reachability and model reroute probe is reported as skipped until the LLM
 * package exposes it.
 */
export async function runSelfCheck(input: {
  config: Config;
  migrationsFolder: string;
}): Promise<SelfCheckReport> {
  const { config } = input;
  const checks: CheckResult[] = [
    { name: "config", status: "ok", detail: { roles: config.KEEL_ROLES.join(",") } },
    {
      name: "platform",
      status: "ok",
      detail: { platform: process.platform, arch: process.arch, node: process.versions.node },
    },
  ];

  const sql = postgres(config.DATABASE_URL, {
    max: 1,
    connect_timeout: 10,
    idle_timeout: 5,
    onnotice: () => {},
    connection: {
      application_name: "keel-self-check",
      default_transaction_read_only: true,
      statement_timeout: 10_000,
    },
  });
  try {
    try {
      const [row] = await sql<
        { version: string }[]
      >`select current_setting('server_version') as version`;
      checks.push({
        name: "database",
        status: "ok",
        detail: { serverVersion: row?.version ?? "" },
      });
    } catch (error) {
      checks.push({ name: "database", status: "fail", detail: { code: errorCode(error) } });
      return finish(config, checks);
    }

    for (const [name, check] of [
      ["migrations", () => checkMigrations(sql, input.migrationsFolder)],
      ["vector_backend", () => checkVectorBackend(sql, config)],
      ["runtime_flags", () => checkFlags(sql, config)],
      ["dbos", () => checkDbos(sql)],
    ] as const) {
      try {
        checks.push(await check());
      } catch (error) {
        checks.push({ name, status: "fail", detail: { code: errorCode(error) } });
      }
    }
    checks.push({ name: "providers", status: "skipped", detail: { reason: "not_implemented" } });
  } finally {
    await sql.end({ timeout: 5 });
  }
  return finish(config, checks);
}

function finish(config: Config, checks: CheckResult[]): SelfCheckReport {
  return {
    ok: checks.every((check) => check.status !== "fail"),
    release: config.KEEL_RELEASE,
    checks,
  };
}

async function checkMigrations(sql: postgres.Sql, folder: string): Promise<CheckResult> {
  let known: { tag: string; when: number }[];
  try {
    const journal = journalSchema.parse(
      JSON.parse(readFileSync(join(folder, "meta", "_journal.json"), "utf8")),
    );
    known = journal.entries;
  } catch {
    return { name: "migrations", status: "fail", detail: { reason: "journal_unreadable" } };
  }
  const [table] = await sql<{ exists: boolean }[]>`
    select to_regclass('drizzle.__drizzle_migrations') is not null as exists`;
  const applied = table?.exists
    ? (
        await sql<{ createdAt: string }[]>`
        select created_at::text as "createdAt" from drizzle.__drizzle_migrations`
      ).map((row) => Number(row.createdAt))
    : [];
  const appliedSet = new Set(applied);
  const pending = known.filter((entry) => !appliedSet.has(entry.when)).length;
  const unknownToRelease = applied.filter((when) => !known.some((entry) => entry.when === when));
  // Pending migrations are expected before a deploy (they run after the drain); a database that
  // is ahead of this release is expected on rollback (migrations are expand-only). Both warn.
  return {
    name: "migrations",
    status: pending > 0 || unknownToRelease.length > 0 ? "warn" : "ok",
    detail: {
      known: known.length,
      applied: applied.length,
      pending,
      ahead: unknownToRelease.length,
    },
  };
}

async function checkVectorBackend(sql: postgres.Sql, config: Config): Promise<CheckResult> {
  if (config.KB_VECTOR_BACKEND === "memory") {
    return { name: "vector_backend", status: "ok", detail: { backend: "memory" } };
  }
  const [row] = await sql<{ version: string | null }[]>`
    select (select extversion from pg_extension where extname = 'vector') as version`;
  if (row?.version) {
    return {
      name: "vector_backend",
      status: "ok",
      detail: { backend: "pgvector", version: row.version },
    };
  }
  const [available] = await sql<{ version: string | null }[]>`
    select (select default_version from pg_available_extensions where name = 'vector') as version`;
  return available?.version
    ? {
        name: "vector_backend",
        status: "warn",
        detail: { backend: "pgvector", installed: false, available: available.version },
      }
    : { name: "vector_backend", status: "fail", detail: { backend: "pgvector", available: false } };
}

async function checkFlags(sql: postgres.Sql, config: Config): Promise<CheckResult> {
  const [table] = await sql<{ exists: boolean }[]>`
    select to_regclass('app.runtime_flags') is not null as exists`;
  if (!table?.exists) return { name: "runtime_flags", status: "warn", detail: { table: false } };
  const rows = await sql<{ name: string; value: unknown }[]>`
    select name, value from app.runtime_flags`;
  const value = (name: string) => rows.find((row) => row.name === name)?.value;
  const invalid = rows.some(
    (row) =>
      (row.name === "drain" ||
        row.name === "outbound_enabled" ||
        row.name.startsWith("outbound_enabled:")) &&
      typeof row.value !== "boolean",
  );
  return {
    name: "runtime_flags",
    status: invalid ? "fail" : "ok",
    detail: {
      draining: value("drain") === true,
      outboundFlag:
        config.OUTBOUND_ENABLED && !invalid && value("outbound_enabled") !== false ? "on" : "off",
    },
  };
}

async function checkDbos(sql: postgres.Sql): Promise<CheckResult> {
  const [schema] = await sql<{ exists: boolean }[]>`
    select to_regclass('dbos.workflow_status') is not null as exists`;
  if (!schema?.exists) {
    // First start: the worker creates the DBOS system schema when it launches.
    return { name: "dbos", status: "ok", detail: { initialized: false } };
  }
  // DBOS stores this as bigint, returned as text by postgres.js.
  const [migration] = await sql<{ version: string }[]>`
    select version from dbos.dbos_migrations order by version desc limit 1`;
  const [counts] = await sql<{ active: number }[]>`
    select count(*)::int as active from dbos.workflow_status
    where status in ('PENDING', 'ENQUEUED', 'DELAYED')`;
  return {
    name: "dbos",
    status: migration ? "ok" : "fail",
    detail: { initialized: true, version: migration?.version ?? null, active: counts?.active ?? 0 },
  };
}
