import { createHmac } from "node:crypto";
import { migrateSystemDatabase } from "@dbos-inc/dbos-sdk/internal/system_database";
import { GlobalLogger } from "@dbos-inc/dbos-sdk/internal/telemetry/logs";
import { createDb, type DbClient, runMigrations, sourceMigrationsFolder } from "@keel/db";
import { createLogger } from "@keel/observability";
import { startTestPostgres, type TestPostgres } from "@keel/testing";

import { vi } from "vitest";

/** Wait for a transaction blocked on our advisory lock in this test database. */
export async function waitForAdvisoryWaiter(db: DbClient) {
  await vi.waitFor(
    async () => {
      const rows = await db.sql`
      select 1 from pg_stat_activity where datname = current_database()
        and wait_event_type = 'Lock' and wait_event = 'advisory'`;
      if (!rows.length) throw new Error("No advisory lock waiter");
    },
    { timeout: 3_000, interval: 10 },
  );
}

export const silentLogger = createLogger({ level: "silent" });

export interface IntakeTestDb {
  pg: TestPostgres;
  db: DbClient;
  stop(): Promise<void>;
}

/**
 * Real PostgreSQL with the app schema and the DBOS system schema created by the installed SDK's
 * own migrations, so `dbos.enqueue_workflow` is the real function. DBOS itself is not launched:
 * enqueued rows stay `ENQUEUED`, which is what these tests inspect.
 */
export async function startIntakeDb(): Promise<IntakeTestDb> {
  const pg = await startTestPostgres();
  await runMigrations(pg.url, sourceMigrationsFolder);
  await migrateSystemDatabase(pg.url, new GlobalLogger(undefined, { logLevel: "error" }));
  const db = createDb(pg.url, { max: 6 });
  return {
    pg,
    db,
    stop: async () => {
      await db.close();
      await pg.stop();
    },
  };
}

export interface WorkflowRow {
  id: string;
  name: string;
  queue: string;
  status: string;
  partition: string | null;
  version: string | null;
  createdAt: string;
  inputs: string;
}

export async function workflows(db: DbClient, like = "%"): Promise<WorkflowRow[]> {
  return db.sql<WorkflowRow[]>`
    select s.workflow_uuid as id, s.name, s.queue_name as queue, s.status,
           s.queue_partition_key as partition, s.application_version as version,
           s.created_at::text as "createdAt", i.inputs
    from dbos.workflow_status s join dbos.workflow_input i using (workflow_uuid)
    where s.workflow_uuid like ${like}
    order by s.created_at, s.workflow_uuid`;
}

export async function inboxRows(db: DbClient, chatId: string) {
  return db.sql<{ eventKey: string; dispatchState: string; body: string | null }[]>`
    select event_key as "eventKey", dispatch_state as "dispatchState", body
    from app.inbox_events where chat_id = ${chatId}
    order by received_at, id`;
}

export const TELEGRAM = {
  botToken: "123456789:test-bot-token-not-real",
  secretToken: "tg-webhook-secret-for-tests",
  callbackSecret: "tg-callback-signing-secret-for-tests-0001",
};

export const WHATSAPP = {
  accessToken: "wa-test-access-token",
  phoneNumberId: "105555550001234",
  appSecret: "wa-test-app-secret",
  verifyToken: "wa-verify-token",
};

export function telegramUpdate(chatId: number, messageId: number, text: string, updateId = 1) {
  return {
    update_id: updateId,
    message: {
      message_id: messageId,
      date: 1_765_945_200,
      chat: { id: chatId, type: "private" },
      from: { id: chatId, is_bot: false, first_name: "Rina" },
      text,
    },
  };
}

export function signWhatsApp(body: string): string {
  return `sha256=${createHmac("sha256", WHATSAPP.appSecret).update(body).digest("hex")}`;
}
