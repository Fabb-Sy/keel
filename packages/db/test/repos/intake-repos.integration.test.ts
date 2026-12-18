import { InboxEventId, OutboxKey, ProviderMessageId } from "@keel/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createConversationControlsRepo,
  createInboxRepo,
  createStatusEventsRepo,
  createSuppressionsRepo,
} from "../../src/repos/index.js";
import { startMigratedDb, type TestDb, telegramEvent } from "./helpers.js";

describe("intake repos against real Postgres", () => {
  let t: TestDb;

  beforeAll(async () => {
    t = await startMigratedDb();
  }, 180_000);

  afterAll(async () => {
    await t?.stop();
  });

  describe("inbox", () => {
    it("deduplicates on (channel, account, event_key) and keys by chat", async () => {
      const inbox = createInboxRepo({ sql: t.db.sql });
      const first = await inbox.insert(telegramEvent("2001", "7"));
      const again = await inbox.insert(telegramEvent("2001", "7"));
      const otherChat = await inbox.insert(telegramEvent("2002", "7"));
      expect(first.status).toBe("inserted");
      expect(again.status).toBe("duplicate");
      expect(otherChat.status).toBe("inserted");
    });

    it("keeps insertion order inside one transaction and locks held rows in inbox order", async () => {
      const ids = await t.db.sql.begin(async (tx) => {
        const inbox = createInboxRepo({ sql: tx });
        const out: string[] = [];
        for (const messageId of ["100", "99", "101"]) {
          const result = await inbox.insert(
            telegramEvent("3001", messageId, { dispatchState: "held_for_drain" }),
          );
          if (result.status === "inserted") out.push(result.id);
        }
        return out;
      });
      expect(ids).toHaveLength(3);

      const inbox = createInboxRepo({ sql: t.db.sql });
      expect(await inbox.countHeld()).toBe(3);
      const held = await inbox.listHeldForDrain(10);
      expect(held.map((row) => row.eventKey)).toEqual(["3001:100", "3001:99", "3001:101"]);

      const locked = await t.db.sql.begin(async (tx) => {
        const row = await createInboxRepo({ sql: tx }).lockNextHeld();
        if (row) await createInboxRepo({ sql: tx }).setDispatchState(row.id, "dispatched");
        return row;
      });
      expect(locked?.eventKey).toBe("3001:100");
      const reloaded = await inbox.getById(InboxEventId(locked?.id ?? ""));
      expect(reloaded?.dispatchState).toBe("dispatched");
      expect(reloaded?.dispatchedAt).toBeInstanceOf(Date);
      expect(await inbox.countHeld()).toBe(2);
    });

    it("implements the core InboxRepo port", async () => {
      const inbox = createInboxRepo({ sql: t.db.sql });
      const recorded = await inbox.record(
        {
          type: "message",
          channel: "web",
          accountId: "web",
          chatId: "sess-1",
          eventKey: "sess-1:4c1f6c56-2f6a-4f0e-9d57-6a1d8c1e0a11" as never,
          providerMessageId: ProviderMessageId("4c1f6c56-2f6a-4f0e-9d57-6a1d8c1e0a11"),
          senderId: "sess-1",
          text: "Halo",
          receivedAt: new Date(),
        },
        "held_for_drain",
      );
      expect(recorded.status).toBe("inserted");
      if (recorded.status !== "inserted") return;
      const row = await inbox.getById(recorded.id);
      expect(row?.conversationId).toBe("web:sess-1");
      await inbox.markDispatched(recorded.id);
      expect((await inbox.getById(recorded.id))?.dispatchState).toBe("dispatched");
    });
  });

  describe("status events", () => {
    it("stores receipts once and advances delivery status forward only", async () => {
      await t.db.sql`
        insert into app.outbox_messages (key, channel, account_id, chat_id, body, purpose, state)
        values ('reply:evt-1', 'whatsapp', 'wa-1', '6281200001001', 'Halo', 'reply', 'sent')`;
      const repo = createStatusEventsRepo({ sql: t.db.sql });
      const base = {
        type: "status" as const,
        channel: "whatsapp" as const,
        accountId: "wa-1",
        providerMessageId: ProviderMessageId("wamid.OUT001"),
        outboxKey: OutboxKey("reply:evt-1"),
      };

      const delivered = await repo.record({
        ...base,
        status: "delivered",
        occurredAt: new Date("2026-12-17T10:00:05Z"),
      });
      expect(delivered).toEqual({ status: "inserted", outboxRowsAdvanced: 1 });

      for (const mismatch of [
        { accountId: "other" },
        { providerMessageId: ProviderMessageId("wamid.OTHER") },
        { channel: "telegram" as const },
      ]) {
        const result = await repo.record({
          ...base,
          ...mismatch,
          status: "read",
          occurredAt: new Date("2026-12-17T10:00:10Z"),
        });
        expect(result).toEqual({ status: "inserted", outboxRowsAdvanced: 0 });
      }

      const lateSent = await repo.record({
        ...base,
        status: "sent",
        occurredAt: new Date("2026-12-17T10:00:00Z"),
      });
      expect(lateSent).toEqual({ status: "inserted", outboxRowsAdvanced: 0 });

      const duplicate = await repo.record({
        ...base,
        status: "delivered",
        occurredAt: new Date("2026-12-17T10:00:05Z"),
      });
      expect(duplicate).toEqual({ status: "duplicate" });

      const read = await repo.record({
        ...base,
        outboxKey: undefined,
        status: "read",
        occurredAt: new Date("2026-12-17T10:01:00Z"),
      });
      expect(read).toEqual({ status: "inserted", outboxRowsAdvanced: 1 });

      const [row] = await t.db.sql<{ deliveryStatus: string; providerMessageId: string }[]>`
        select delivery_status as "deliveryStatus", provider_message_id as "providerMessageId"
        from app.outbox_messages where key = 'reply:evt-1'`;
      expect(row).toEqual({ deliveryStatus: "read", providerMessageId: "wamid.OUT001" });
      const [count] = await t.db.sql<{ n: number }[]>`
        select count(*)::int as n from app.status_events where provider_message_id = 'wamid.OUT001' and channel = 'whatsapp' and payload->>'accountId' = 'wa-1'`;
      expect(count?.n).toBe(3);
    });
  });

  describe("suppressions", () => {
    it("adds idempotently, reports and removes", async () => {
      const repo = createSuppressionsRepo({ sql: t.db.sql });
      const input = {
        channel: "telegram" as const,
        chatId: "4001",
        reason: "opt_out_keyword",
        source: "intake",
      };
      expect(await repo.isSuppressed("telegram", "4001")).toBe(false);
      expect(await repo.add(input)).toBe(true);
      expect(await repo.add(input)).toBe(false);
      expect(await repo.isSuppressed("telegram", "4001")).toBe(true);
      expect(await repo.isSuppressed("whatsapp", "4001")).toBe(false);
      expect(await repo.remove("telegram", "4001")).toBe(true);
      expect(await repo.isSuppressed("telegram", "4001")).toBe(false);
    });
  });

  describe("conversation controls", () => {
    it("defaults to agent and upserts the mode, returning the previous one", async () => {
      const repo = createConversationControlsRepo({ sql: t.db.sql });
      expect(await repo.getMode("telegram:5001")).toBe("agent");
      const input = {
        conversationId: "telegram:5001",
        channel: "telegram" as const,
        chatId: "5001",
        setBy: "intake",
        reason: "user_requested_human",
      };
      expect(await repo.setMode({ ...input, mode: "human" })).toBe("agent");
      expect(await repo.getMode("telegram:5001")).toBe("human");
      expect(await repo.setMode({ ...input, mode: "agent", setBy: "staff:77" })).toBe("human");
      expect(await repo.getMode("telegram:5001")).toBe("agent");
    });
  });
});
