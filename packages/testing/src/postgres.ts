import { randomBytes } from "node:crypto";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import postgres from "postgres";

/** Same pinned image as CI and the local-docker profile (RND 3.11). */
export const PGVECTOR_IMAGE = "pgvector/pgvector:0.8.7-pg18";

export interface TestPostgres {
  url: string;
  stop(): Promise<void>;
}

/**
 * Provides an empty PostgreSQL 18 + pgvector database for an integration test.
 *
 * - With `TEST_DATABASE_URL` set (CI service container, or the compose database), it creates a
 *   fresh uniquely named database on that server and drops it on `stop()`.
 * - Otherwise it starts a throwaway Testcontainers instance of `PGVECTOR_IMAGE`.
 */
export async function startTestPostgres(): Promise<TestPostgres> {
  const shared = process.env.TEST_DATABASE_URL;
  if (shared) return createScratchDatabase(shared);

  const container = await new PostgreSqlContainer(PGVECTOR_IMAGE)
    .withDatabase("keel_test")
    .withUsername("keel")
    .withPassword("keel_test")
    .start();
  return { url: container.getConnectionUri(), stop: async () => void (await container.stop()) };
}

async function createScratchDatabase(serverUrl: string): Promise<TestPostgres> {
  const name = `keel_test_${randomBytes(6).toString("hex")}`;
  const admin = postgres(serverUrl, { max: 1, onnotice: () => {} });
  await admin.unsafe(`create database "${name}"`);
  const url = new URL(serverUrl);
  url.pathname = `/${name}`;
  return {
    url: url.toString(),
    stop: async () => {
      await admin.unsafe(`drop database if exists "${name}" with (force)`);
      await admin.end({ timeout: 5 });
    },
  };
}
