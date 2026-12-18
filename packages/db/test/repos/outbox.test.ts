import { randomUUID } from "node:crypto";
import { OutboxKey, ProviderMessageId } from "@keel/core";
import { startTestPostgres, type TestPostgres } from "@keel/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type DbClient } from "../../src/client.js";
import { runMigrations, sourceMigrationsFolder } from "../../src/migrate.js";
import { createOutboxRepo, type PgOutboxRepo } from "../../src/repos/outbox.js";

describe("outbox repo (claim protocol) against real Postgres", () => {
  let pg: TestPostgres;
  let client: DbClient;
  let outbox: PgOutboxRepo;

  beforeAll(async () => {
    pg = await startTestPostgres();
    await runMigrations(pg.url, sourceMigrationsFolder);
    client = createDb(pg.url, { max: 3 });
    outbox = createOutboxRepo({ db: client.db });
  }, 180_000);

  afterAll(async () => {
    await client?.close();
    await pg?.stop();
  }, 60_000);

  const newKey = () => OutboxKey(`reply:${randomUUID()}`);
  const enqueue = (key: OutboxKey) =>
    outbox.enqueue({ key, channel: "telegram", chatId: "1001", body: "Halo dari Demo Academy" });

  it("enqueues once per business key", async () => {
    const key = newKey();
    const results = await Promise.all([enqueue(key), enqueue(key), enqueue(key)]);
    expect(results.sort()).toEqual(["created", "exists", "exists"]);
    const row = await outbox.get(key);
    expect(row).toMatchObject({ state: "pending", purpose: "support:reply", accountId: "default" });
  });

  it("records a not-sent marker that is never claimed", async () => {
    const key = newKey();
    const input = { key, channel: "telegram" as const, chatId: "1001" };
    expect(await outbox.recordNotSent(input, "handoff:dispute")).toBe("created");
    expect(await outbox.recordNotSent(input, "handoff:dispute")).toBe("exists");
    expect(await outbox.get(key)).toMatchObject({
      state: "cancelled",
      reason: "handoff:dispute",
      body: "",
    });
    expect(await outbox.claim(key, randomUUID())).toBeNull();
  });

  it("claims a pending row exactly once", async () => {
    const key = newKey();
    await enqueue(key);
    const first = await outbox.claim(key, randomUUID());
    const second = await outbox.claim(key, randomUUID());
    expect(first?.state).toBe("sending");
    expect(first?.body).toBe("Halo dari Demo Academy");
    expect(second).toBeNull();
  });

  it("releases only the owning attempt, and only while sending", async () => {
    const key = newKey();
    await enqueue(key);
    const attempt = randomUUID();
    await outbox.claim(key, attempt);
    expect(await outbox.release(key, randomUUID())).toBe(false);
    expect(await outbox.release(key, attempt)).toBe(true);
    expect((await outbox.get(key))?.state).toBe("pending");
    expect(await outbox.release(key, attempt)).toBe(false);
  });

  it("conditions terminal writes on the attempt id (a stale attempt cannot overwrite)", async () => {
    const key = newKey();
    await enqueue(key);
    const stale = randomUUID();
    await outbox.claim(key, stale);
    await outbox.release(key, stale);
    const current = randomUUID();
    await outbox.claim(key, current);
    expect(await outbox.markUnknown(key, stale, "late")).toBe(false);
    expect(await outbox.markFailed(key, stale, "late")).toBe(false);
    expect(await outbox.markCancelled(key, stale, "late")).toBe(false);
    expect(await outbox.markSent(key, stale, ProviderMessageId("late"))).toBe(false);
    expect(await outbox.markSent(key, current, ProviderMessageId("tg-77"))).toBe(true);
    const row = await outbox.get(key);
    expect(row).toMatchObject({ state: "sent", providerMessageId: "tg-77" });
    expect(row?.sentAt).toBeInstanceOf(Date);
    expect(await outbox.markFailed(key, current, "late")).toBe(false);
  });

  it("allows the owning attempt to settle an unknown row, but nothing resends it", async () => {
    const key = newKey();
    await enqueue(key);
    const attempt = randomUUID();
    await outbox.claim(key, attempt);
    expect(await outbox.markUnknown(key, attempt, "http_5xx")).toBe(true);
    expect(await outbox.claim(key, randomUUID())).toBeNull();
    expect(await outbox.release(key, attempt)).toBe(false);
  });

  it("fails a pending row after pre-send retries run out, never a claimed one", async () => {
    const key = newKey();
    await enqueue(key);
    expect(await outbox.failPending(key, "pre_send_retries_exhausted")).toBe(true);
    expect((await outbox.get(key))?.reason).toBe("pre_send_retries_exhausted");

    const claimed = newKey();
    await enqueue(claimed);
    await outbox.claim(claimed, randomUUID());
    expect(await outbox.failPending(claimed, "pre_send_retries_exhausted")).toBe(false);
  });

  it("moves stale sending rows to unknown and resolves unknown rows from evidence", async () => {
    const key = newKey();
    await enqueue(key);
    await outbox.claim(key, randomUUID());
    expect(
      await outbox.markStaleSendingUnknown(new Date(Date.now() - 60_000), "stale"),
    ).not.toContain(key);
    const moved = await outbox.markStaleSendingUnknown(new Date(Date.now() + 60_000), "stale");
    expect(moved).toContain(key);
    expect((await outbox.listByState("unknown", 100)).map((row) => row.key)).toContain(key);
    expect(
      await outbox.resolveUnknown(key, {
        state: "sent",
        providerMessageId: "wamid.1",
        deliveryStatus: "delivered",
        reason: "status_event",
      }),
    ).toBe(true);
    expect(await outbox.resolveUnknown(key, { state: "failed", reason: "again" })).toBe(false);
    expect((await outbox.get(key))?.state).toBe("sent");
  });
});
