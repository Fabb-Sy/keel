import type postgres from "postgres";

/**
 * Anything that runs a tagged-template query: the pool (`DbClient.sql`) or a transaction handle
 * from `sql.begin`. Repos take one so the same code runs inside or outside a transaction.
 */
export type Queryable = postgres.ISql;

/** A pool that can open transactions. */
export type TransactionalSql = postgres.Sql;
