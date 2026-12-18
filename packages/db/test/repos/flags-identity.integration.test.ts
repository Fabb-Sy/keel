import { GuardianId, StudentId } from "@keel/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agentOutboundFlag,
  clearDrainIfNoHeldRows,
  createIdentityRepo,
  createInboxRepo,
  createRuntimeFlagsCache,
  createRuntimeFlagsRepo,
  isWritableFlagName,
  OUTBOUND_FLAG,
} from "../../src/repos/index.js";
import { startMigratedDb, type TestDb, telegramEvent } from "./helpers.js";

async function waitFor(check: () => Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const started = Date.now();
  while (!(await check())) {
    if (Date.now() - started > timeoutMs) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("runtime flags and identity against real Postgres", () => {
  let t: TestDb;

  beforeAll(async () => {
    t = await startMigratedDb();
  }, 180_000);

  afterAll(async () => {
    await t?.stop();
  });

  describe("runtime flags", () => {
    it("creates the drain row, sets and reads it", async () => {
      const flags = createRuntimeFlagsRepo({ sql: t.db.sql });
      await flags.ensureDefaults("r1");
      expect(await flags.isDraining()).toBe(false);
      await flags.setDrain("r1");
      expect(await flags.isDraining()).toBe(true);
      expect(
        await t.db.sql.begin((tx) => createRuntimeFlagsRepo({ sql: tx }).readDrainForShare()),
      ).toBe(true);
      expect(await clearDrainIfNoHeldRows(t.db.sql, "r1")).toEqual({ cleared: true });
      expect(await flags.isDraining()).toBe(false);
    });

    it("does not clear the flag when an intake commits a held row while the clear waits (QA #29)", async () => {
      const flags = createRuntimeFlagsRepo({ sql: t.db.sql });
      await flags.setDrain("r1");

      let clearing: Promise<unknown> | undefined;
      await t.db.sql.begin(async (tx) => {
        expect(await createRuntimeFlagsRepo({ sql: tx }).readDrainForShare()).toBe(true);
        clearing = clearDrainIfNoHeldRows(t.db.sql, "r1");
        // Wait until the clear transaction is blocked on our FOR SHARE lock.
        await waitFor(async () => {
          const rows = await t.db.sql`
            select 1 from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock' and query ilike '%runtime_flags%for update%'`;
          return rows.length > 0;
        });
        await createInboxRepo({ sql: tx }).insert(
          telegramEvent("6001", "1", { dispatchState: "held_for_drain" }),
        );
      });

      expect(await clearing).toEqual({ cleared: false, reason: "held_rows_remain", held: 1 });
      expect(await flags.isDraining()).toBe(true);

      await t.db
        .sql`update app.inbox_events set dispatch_state = 'dispatched' where chat_id = '6001'`;
      expect(await clearDrainIfNoHeldRows(t.db.sql, "r1")).toEqual({ cleared: true });
    });

    it("combines the env switch, the global flag and per-agent flags with a short cache", async () => {
      const repo = createRuntimeFlagsRepo({ sql: t.db.sql });
      let now = 0;
      const clock = { now: () => new Date(now) };
      const cache = createRuntimeFlagsCache({ repo, envOutboundEnabled: true, ttlMs: 1000, clock });

      expect(await cache.outboundEnabled()).toBe(true);
      expect(await cache.outboundEnabled("retention")).toBe(true);

      await repo.set(agentOutboundFlag("retention"), false, "r1");
      expect(await cache.outboundEnabled("retention")).toBe(true); // cached
      now += 1001;
      expect(await cache.outboundEnabled("retention")).toBe(false);
      expect(await cache.outboundEnabled("support")).toBe(true);

      await repo.set(OUTBOUND_FLAG, false, "r1");
      cache.invalidate();
      expect(await cache.outboundEnabled("support")).toBe(false);

      await repo.set(OUTBOUND_FLAG, true, "r1");
      const envOff = createRuntimeFlagsCache({ repo, envOutboundEnabled: false });
      expect(await envOff.outboundEnabled("support")).toBe(false);

      await repo.setDrain("r1");
      expect(await cache.isDraining()).toBe(true); // never cached
      await clearDrainIfNoHeldRows(t.db.sql, "r1");
      expect(await cache.isDraining()).toBe(false);
    });

    it("does not repopulate the cache from a load started before invalidation", async () => {
      const repo = createRuntimeFlagsRepo({ sql: t.db.sql });
      const old = Promise.withResolvers<Awaited<ReturnType<typeof repo.list>>>();
      let calls = 0;
      const cache = createRuntimeFlagsCache({
        repo: {
          ...repo,
          list: () =>
            ++calls === 1
              ? old.promise
              : Promise.resolve([
                  { name: OUTBOUND_FLAG, value: false, setAt: new Date(), release: null },
                ]),
        },
        envOutboundEnabled: true,
      });
      const pending = cache.outboundEnabled();
      cache.invalidate();
      old.resolve([]);
      await pending;
      expect(await cache.outboundEnabled()).toBe(false);
    });

    it("only lets the admin API write outbound flags", () => {
      expect(isWritableFlagName("outbound_enabled")).toBe(true);
      expect(isWritableFlagName("outbound_enabled:retention")).toBe(true);
      expect(isWritableFlagName("drain")).toBe(false);
      expect(isWritableFlagName("outbound_enabled:")).toBe(false);
      expect(isWritableFlagName("outbound_enabled:Bad Name")).toBe(false);
    });
  });

  describe("identity", () => {
    it("never overwrites a concurrent Telegram binding via the pool", async () => {
      const [student] = await t.db.sql<{ id: string }[]>`
        insert into sis.students (full_name, is_adult) values ('Demo Student', true) returning id`;
      const repo = createIdentityRepo({ sql: t.db.sql });
      const subject = { kind: "student" as const, id: StudentId(student?.id ?? "") };
      const results = await Promise.all(
        ["7100", "7200"].map((chat) => repo.bindTelegramChat(subject, chat)),
      );
      expect(results.sort()).toEqual(["bound", "conflict"]);
    });

    it("resolves Telegram and WhatsApp chats to students and guardians, and binds safely", async () => {
      const [adult] = await t.db.sql<{ id: string }[]>`
        insert into sis.students (full_name, is_adult, phone_e_164, telegram_chat_id)
        values ('Rina Putri', true, '+6281200001001', '7001') returning id`;
      const [minor] = await t.db.sql<{ id: string }[]>`
        insert into sis.students (full_name, is_adult) values ('Bayu Pratama', false) returning id`;
      const [guardian] = await t.db.sql<{ id: string }[]>`
        insert into sis.guardians (student_id, full_name, relationship, phone_e_164)
        values (${minor?.id ?? ""}, 'Dewi Pratama', 'mother', '+6281200002002') returning id`;
      const adultId = StudentId(adult?.id ?? "");
      const minorId = StudentId(minor?.id ?? "");
      const guardianId = GuardianId(guardian?.id ?? "");

      const identity = createIdentityRepo({ sql: t.db.sql });
      expect(await identity.resolve("telegram", "7001")).toEqual([
        { kind: "student", studentId: adultId },
      ]);
      expect(await identity.resolve("whatsapp", "6281200001001")).toEqual([
        { kind: "student", studentId: adultId },
      ]);
      expect(await identity.resolve("whatsapp", "6281200002002")).toEqual([
        { kind: "guardian", guardianId, studentId: minorId },
      ]);
      expect(await identity.resolve("whatsapp", "+6281200001001")).toEqual([
        { kind: "student", studentId: adultId },
      ]);
      expect(await identity.resolve("whatsapp", "06281200001001")).toEqual([]);
      expect(await identity.resolve("whatsapp", "++6281200001001")).toEqual([]);
      expect(await identity.resolve("whatsapp", "not-a-number")).toEqual([]);
      expect(await identity.resolve("web", "sess-1")).toEqual([]);

      expect(await identity.bindTelegramChat({ kind: "guardian", id: guardianId }, "7002")).toBe(
        "bound",
      );
      expect(await identity.bindTelegramChat({ kind: "guardian", id: guardianId }, "7002")).toBe(
        "already_bound",
      );
      expect(await identity.bindTelegramChat({ kind: "student", id: adultId }, "7999")).toBe(
        "conflict",
      );
      expect(
        await identity.bindTelegramChat(
          { kind: "student", id: StudentId("00000000-0000-4000-8000-000000000000") },
          "7003",
        ),
      ).toBe("not_found");
      expect(await identity.resolve("telegram", "7002")).toEqual([
        { kind: "guardian", guardianId, studentId: minorId },
      ]);

      await t.db.sql`update sis.students set deleted_at = now() where id = ${minorId}`;
      expect(await identity.resolve("telegram", "7002")).toEqual([]);
    });
  });
});
