import { type EventKey, eventKey } from "@keel/core";
import { startTestPostgres, type TestPostgres } from "@keel/testing";
import { createDb, type DbClient } from "../../src/client.js";
import { runMigrations, sourceMigrationsFolder } from "../../src/migrate.js";
import { conversationIdFor, type NewInboxEvent } from "../../src/repos/index.js";

export interface TestDb {
  pg: TestPostgres;
  db: DbClient;
  stop(): Promise<void>;
}

/** Real PostgreSQL 18 with the app schema: TEST_DATABASE_URL if set, otherwise Testcontainers. */
export async function startMigratedDb(): Promise<TestDb> {
  const pg = await startTestPostgres();
  await runMigrations(pg.url, sourceMigrationsFolder);
  const db = createDb(pg.url, { max: 4 });
  return {
    pg,
    db,
    stop: async () => {
      await db.close();
      await pg.stop();
    },
  };
}

export function telegramEvent(
  chatId: string,
  messageId: string,
  overrides: Partial<NewInboxEvent> = {},
): NewInboxEvent {
  const key: EventKey = eventKey({ chatId, messageId });
  return {
    channel: "telegram",
    accountId: "bot-1",
    eventKey: key,
    chatId,
    conversationId: conversationIdFor("telegram", chatId),
    providerMessageId: messageId,
    senderId: chatId,
    body: "Halo, kapan kelas Python dimulai?",
    dispatchState: "dispatched",
    ...overrides,
  };
}
