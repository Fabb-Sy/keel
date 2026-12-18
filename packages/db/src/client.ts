import { sql } from "drizzle-orm";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema/index.js";

export type Schema = typeof schema;
export type Database = PostgresJsDatabase<Schema>;

export interface DbClient {
  db: Database;
  /** Raw postgres.js client, for health checks and `LISTEN`. */
  sql: postgres.Sql;
  close(): Promise<void>;
}

export interface DbOptions {
  /** Pool size; keep small on the phone (RND 3.4). */
  max?: number;
  applicationName?: string;
}

/** Creates a pooled connection. Pure JavaScript driver, so the bundle carries no native addon. */
export function createDb(url: string, options: DbOptions = {}): DbClient {
  const client = postgres(url, {
    max: options.max ?? 10,
    idle_timeout: 30,
    connect_timeout: 10,
    onnotice: () => {},
    connection: { application_name: options.applicationName ?? "keel" },
  });
  return {
    db: drizzle({ client, schema, casing: "snake_case" }),
    sql: client,
    close: () => client.end({ timeout: 5 }),
  };
}

export type DbHealth = { ok: true; latencyMs: number } | { ok: false; error: string };

/** Runs `select 1` with a timeout. Never throws. */
export async function checkDb(client: DbClient, timeoutMs = 2000): Promise<DbHealth> {
  const started = performance.now();
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs} ms`)), timeoutMs);
    });
    await Promise.race([client.db.execute(sql`select 1`), timeout]);
    return { ok: true, latencyMs: Math.round(performance.now() - started) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    clearTimeout(timer);
  }
}
