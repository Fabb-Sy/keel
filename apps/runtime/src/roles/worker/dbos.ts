import { DBOS, type DLogger } from "@dbos-inc/dbos-sdk";
import type { Logger } from "@keel/observability";
import { CHAT_QUEUE, PENDING_QUEUE } from "../api/workflows.js";

export const DBOS_APP_NAME = "keel";
export const DBOS_SYSTEM_SCHEMA = "dbos";
export const RETENTION_QUEUE = "retention";
export const INGEST_QUEUE = "ingest";

/**
 * Queues (RND 6.5). `chat` is partitioned by conversation with partition concurrency 1, so one
 * conversation runs one turn at a time, and keeps a reserved worker concurrency of its own.
 * Approvals, retention and ingest each run one at a time.
 */
export const QUEUE_OPTIONS = {
  [CHAT_QUEUE]: { workerConcurrency: 4, partitionConcurrency: 1 },
  [PENDING_QUEUE]: { workerConcurrency: 1 },
  [RETENTION_QUEUE]: { workerConcurrency: 1 },
  [INGEST_QUEUE]: { workerConcurrency: 1 },
} as const;

/**
 * Pool sizing (RND 3.4, QA #34): 6 system-database connections and one queue dispatch at a
 * time, which leaves room for step checkpoints and status writes under load.
 */
export const DBOS_POOL_SIZE = 6;
export const DBOS_MAX_CONCURRENT_DISPATCHES = 1;

/** DBOS embeds exception stacks and arguments even in string log entries. */
export function dbosLogger(logger: Logger): DLogger {
  const child = logger.child({ component: "dbos" });
  return {
    info: () => child.debug("workflow engine event"),
    debug: () => child.debug("workflow engine diagnostic"),
    warn: () => child.warn("workflow engine warning"),
    error: () => child.error("workflow engine error"),
  };
}

/**
 * `DBOS.setConfig` for the worker. The system schema `dbos` lives in the application database
 * (one database, schemas `app`, `sis`, `dbos`). `applicationVersion` comes from `KEEL_RELEASE`
 * (never `DBOS__APPVERSION`). OTLP export inside DBOS stays off: Keel traces through
 * `@keel/observability`, and DBOS's OTLP path would load optional modules the single-file
 * bundle does not carry. Call before registering workflows and before `DBOS.launch()`.
 */
export function configureDbos(input: {
  databaseUrl: string;
  release: string;
  logger: Logger;
  poolSize?: number;
}): void {
  DBOS.setConfig({
    name: DBOS_APP_NAME,
    systemDatabaseUrl: input.databaseUrl,
    systemDatabaseSchemaName: DBOS_SYSTEM_SCHEMA,
    systemDatabasePoolSize: input.poolSize ?? DBOS_POOL_SIZE,
    // LISTEN borrows one of the six. Limit pollers to two, leaving two for checkpoints.
    systemDatabasePollingConcurrency: 2,
    maxConcurrentQueueDispatches: DBOS_MAX_CONCURRENT_DISPATCHES,
    applicationVersion: input.release,
    enableOTLP: false,
    logger: dbosLogger(input.logger),
  });
}

/** Persists the queue definitions. DBOS requires `launch()` first. */
export async function registerQueues(): Promise<void> {
  for (const [name, options] of Object.entries(QUEUE_OPTIONS)) {
    await DBOS.registerQueue(name, options);
  }
}
