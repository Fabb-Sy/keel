import { type Database, schema } from "@keel/db";
import { getTableName, type SQL, sql } from "drizzle-orm";
import { toSnakeCase } from "drizzle-orm/casing";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import { isSyntheticPhone } from "./contacts.js";
import type { SeedRows } from "./generate.js";

export interface TableWriteCount {
  /** Rows the seed defines for this table. */
  rows: number;
  inserted: number;
  /** Existing rows whose content differed and was overwritten. */
  updated: number;
  /** Existing rows already identical (left untouched, no write). */
  unchanged: number;
}

export type SeedTable = keyof SeedRows;
export type WriteReport = Record<SeedTable, TableWriteCount> & {
  pruned: Partial<Record<SeedTable, number>>;
};

export interface WriteOptions {
  /** Delete seeded rows that the current seed no longer defines. Off by default. */
  prune?: boolean;
}

const CHUNK = 500;
type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];

type Table = PgTable & { id: PgColumn };

// Fingerprint the stored values including nullable fields and audit timestamps. Use the
// same timezone on every run so that timestamptz columns have canonical JSON values.
function fingerprint(alias: SQL): SQL {
  return sql`sha256(convert_to(to_jsonb(${alias}.*)::text, 'UTF8'))`;
}

async function remember(tx: Tx, table: Table, ids: string[]) {
  if (!ids.length) return;
  await tx.execute(sql`
    insert into sis.seed_ownership (table_name, row_id, row_hash)
    select ${getTableName(table)}, t.id, ${fingerprint(sql`t`)}
    from ${table} t where t.id = any(${sql.param(ids)}::uuid[])
    on conflict (table_name, row_id) do update set row_hash = excluded.row_hash`);
}

// Refuse collisions and operator edits before allowing an upsert. The transaction holds
// write locks from inspection through pruning, upserts and ownership recording.
async function checkConflicts(tx: Tx, table: Table, ids: string[]) {
  const conflicts = await tx.execute(sql`
    select 1 from ${table} t
    left join sis.seed_ownership o on o.table_name = ${getTableName(table)} and o.row_id = t.id
    where t.id = any(${sql.param(ids)}::uuid[])
      and o.row_hash is distinct from ${fingerprint(sql`t`)}
    limit 1`);
  if (conflicts.length)
    throw new Error(`seed conflict in ${getTableName(table)}: unowned or edited row`);
}

async function upsert(
  tx: Tx,
  table: Table,
  rows: ReadonlyArray<Record<string, unknown> & { id: string }>,
): Promise<TableWriteCount> {
  const count: TableWriteCount = { rows: rows.length, inserted: 0, updated: 0, unchanged: 0 };
  const first = rows[0];
  if (!first) return count;
  const columns = Object.keys(first).filter((key) => key !== "id");
  const set = Object.fromEntries(
    columns.map((key) => [key, sql.raw(`excluded."${toSnakeCase(key)}"`)]),
  );
  const current = sql.raw(
    `(${columns.map((key) => `${getTableName(table)}."${toSnakeCase(key)}"`).join(", ")})`,
  );
  const incoming = sql.raw(
    `(${columns.map((key) => `excluded."${toSnakeCase(key)}"`).join(", ")})`,
  );
  await checkConflicts(
    tx,
    table,
    rows.map((row) => row.id),
  );

  for (let start = 0; start < rows.length; start += CHUNK) {
    const chunk = rows.slice(start, start + CHUNK);
    const written = await tx
      .insert(table)
      .values(chunk as never)
      .onConflictDoUpdate({
        target: table.id,
        set,
        setWhere: sql`${current} is distinct from ${incoming}`,
      })
      .returning({ id: table.id, inserted: sql<boolean>`old.id is null` });
    await remember(
      tx,
      table,
      written.map((row) => String(row.id)),
    );
    const inserted = written.filter((row) => row.inserted).length;
    count.inserted += inserted;
    count.updated += written.length - inserted;
    count.unchanged += chunk.length - written.length;
  }
  return count;
}

/** Suppressions are append-only facts keyed by `(channel, chat_id)`: insert if missing. */
async function insertMissing(tx: Tx, rows: SeedRows["suppressions"]): Promise<TableWriteCount> {
  const count: TableWriteCount = { rows: rows.length, inserted: 0, updated: 0, unchanged: 0 };
  for (let start = 0; start < rows.length; start += CHUNK) {
    const chunk = rows.slice(start, start + CHUNK);
    const written = await tx
      .insert(schema.suppressions)
      .values(chunk)
      .onConflictDoNothing()
      .returning({ id: schema.suppressions.id });
    await remember(
      tx,
      schema.suppressions,
      written.map((row) => row.id),
    );
    count.inserted += written.length;
    count.unchanged += chunk.length - written.length;
  }
  return count;
}

// Delete children first, then only parents with no remaining references. This prevents
// ON DELETE CASCADE from touching an operator's booking, attendance or guardian.
async function pruneStale(tx: Tx, rows: SeedRows): Promise<WriteReport["pruned"]> {
  const pruned: WriteReport["pruned"] = {};
  const prune = async (key: SeedTable, safe: SQL = sql`true`) => {
    const keep = rows[key].map((row) => row.id);
    const removed = await tx.execute(sql`
      with removed as (
        delete from ${schema[key]} t using sis.seed_ownership o
        where o.table_name = ${key} and o.row_id = t.id
          and o.row_hash = ${fingerprint(sql`t`)}
          and not (t.id = any(${sql.param(keep)}::uuid[]))
          and ${safe}
        returning t.id
      )
      delete from sis.seed_ownership o using removed
      where o.table_name = ${key} and o.row_id = removed.id returning 1`);
    pruned[key] = removed.length;
  };
  await prune("suppressions");
  await prune("consents");
  await prune("attendance");
  await prune("bookings");
  await prune("guardians", sql`not exists (select 1 from sis.consents where subject_id = t.id)`);
  await prune(
    "students",
    sql`
    not exists (select 1 from sis.consents where subject_id = t.id)
    and not exists (select 1 from sis.guardians where student_id = t.id)
    and not exists (select 1 from sis.bookings where student_id = t.id)
    and not exists (select 1 from sis.attendance where student_id = t.id)`,
  );
  await prune(
    "sessions",
    sql`
    not exists (select 1 from sis.bookings where session_id = t.id)
    and not exists (select 1 from sis.attendance where session_id = t.id)`,
  );
  await prune("courses", sql`not exists (select 1 from sis.sessions where course_id = t.id)`);
  return pruned;
}

// The low-level writer is also exported. Reject modified fixtures before recording ownership.
function checkContacts(rows: SeedRows) {
  for (const person of [...rows.students, ...rows.guardians]) {
    if (
      !/^Demo (Student|Guardian) \d{4,5}$/.test(person.fullName) ||
      (person.phoneE164 != null && !isSyntheticPhone(person.phoneE164)) ||
      (person.telegramChatId != null && !/^synth_learner_g?\d{4,5}$/.test(person.telegramChatId)) ||
      (person.email != null &&
        !/^(student|guardian)\.\d{4,5}@((?:[a-z0-9-]+\.)+example|example\.com)$/.test(person.email))
    ) {
      throw new Error("invalid synthetic contact");
    }
  }
  for (const row of rows.suppressions) {
    const valid =
      row.channel === "telegram"
        ? /^synth_learner_g?\d{4,5}$/.test(row.chatId)
        : row.channel === "whatsapp"
          ? isSyntheticPhone(`+${row.chatId}`)
          : row.channel === "web" && /^synth_web_\d{4,5}$/.test(row.chatId);
    if (!valid) throw new Error("invalid synthetic suppression");
  }
}

/** Writes a generated cohort in one transaction, parents before children. */
export async function writeCohort(
  db: Database,
  rows: SeedRows,
  options: WriteOptions = {},
): Promise<WriteReport> {
  checkContacts(rows);
  return db.transaction(async (tx) => {
    await tx.execute(sql`set local time zone 'UTC'`);
    await tx.execute(sql`lock table sis.courses, sis.sessions, sis.students, sis.guardians,
      sis.bookings, sis.attendance, sis.consents, app.suppressions in share row exclusive mode`);
    await tx.execute(sql`create table if not exists sis.seed_ownership (
      table_name text not null, row_id uuid not null, row_hash bytea not null,
      primary key (table_name, row_id)
    )`);
    const pruned = options.prune === true ? await pruneStale(tx, rows) : {};
    return {
      courses: await upsert(tx, schema.courses, rows.courses),
      sessions: await upsert(tx, schema.sessions, rows.sessions),
      students: await upsert(tx, schema.students, rows.students),
      guardians: await upsert(tx, schema.guardians, rows.guardians),
      bookings: await upsert(tx, schema.bookings, rows.bookings),
      attendance: await upsert(tx, schema.attendance, rows.attendance),
      consents: await upsert(tx, schema.consents, rows.consents),
      suppressions: await insertMissing(tx, rows.suppressions),
      pruned,
    };
  });
}
