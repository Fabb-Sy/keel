import { createTelegramChannel } from "@keel/channels";
import { createRuntimeFlagsRepo } from "@keel/db/repos";
import type { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAdminApp } from "../../src/roles/api/admin.js";
import { createApiApp } from "../../src/roles/api/app.js";
import { createIntake } from "../../src/roles/api/intake.js";
import { runRelay } from "../../src/roles/api/relay.js";
import {
  type IntakeTestDb,
  inboxRows,
  silentLogger,
  startIntakeDb,
  TELEGRAM,
  telegramUpdate,
  waitForAdvisoryWaiter,
  workflows,
} from "./helpers.js";

const ADMIN_TOKEN = "admin-token-for-tests-0123456789abcdef";

describe("drain mode, relay and admin API against real Postgres", () => {
  let t: IntakeTestDb;
  let api: Hono;
  let admin: Hono;

  beforeAll(async () => {
    t = await startIntakeDb();
    await createRuntimeFlagsRepo({ sql: t.db.sql }).ensureDefaults("r-old");
    const intake = createIntake({
      sql: t.db.sql,
      release: "r-old",
      staffTelegramUserIds: new Set(),
    });
    api = createApiApp({
      db: t.db,
      release: "r-old",
      isReady: () => true,
      webhooks: { intake, logger: silentLogger, telegram: createTelegramChannel(TELEGRAM) },
    });
    admin = createAdminApp({
      sql: t.db.sql,
      release: "r-new",
      token: ADMIN_TOKEN,
      logger: silentLogger,
    });
  }, 180_000);

  afterAll(async () => {
    await t?.stop();
  });

  const send = (chatId: number, messageId: number, text: string) =>
    api.request("/webhooks/telegram", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-telegram-bot-api-secret-token": TELEGRAM.secretToken,
      },
      body: JSON.stringify(telegramUpdate(chatId, messageId, text)),
    });

  const adminCall = (method: string, path: string, body?: unknown, token = ADMIN_TOKEN) =>
    admin.request(path, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  it("protects the admin API with the bearer token", async () => {
    expect((await adminCall("GET", "/admin/flags", undefined, "wrong")).status).toBe(401);
    expect((await admin.request("/admin/flags")).status).toBe(401);
    expect((await adminCall("GET", "/admin/flags")).status).toBe(200);
  });

  it("reads and writes outbound flags but never the drain flag directly", async () => {
    expect(
      (await adminCall("PUT", "/admin/flags/outbound_enabled:retention", { value: false })).status,
    ).toBe(200);
    expect((await adminCall("PUT", "/admin/flags/drain", { value: true })).status).toBe(404);
    expect((await adminCall("PUT", "/admin/flags/outbound_enabled", { value: "yes" })).status).toBe(
      400,
    );
    const body = (await (await adminCall("GET", "/admin/flags")).json()) as {
      flags: { name: string; value: unknown }[];
    };
    expect(body.flags).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "drain", value: false }),
        expect.objectContaining({ name: "outbound_enabled:retention", value: false }),
      ]),
    );
  });

  it("holds messages while draining, then relays them in inbox order and clears the flag", async () => {
    const drained = await adminCall("POST", "/admin/drain");
    expect(await drained.json()).toMatchObject({ draining: true, heldInboxRows: 0 });

    // Two conversations; message ids chosen so string order differs from arrival order (QA #27).
    expect((await send(2001, 100, "pesan pertama")).status).toBe(200);
    expect((await send(2002, 7, "halo dari chat lain")).status).toBe(200);
    expect((await send(2001, 99, "pesan kedua")).status).toBe(200);
    expect((await send(2001, 101, "pesan ketiga")).status).toBe(200);
    expect((await send(2003, 1, "tolong info jadwal")).status).toBe(200);
    // The user of chat 2003 opts out while the runtime is drained: the relay must not enqueue it.
    expect((await send(2003, 2, "STOP")).status).toBe(200);

    expect((await inboxRows(t.db, "2001")).map((r) => r.dispatchState)).toEqual([
      "held_for_drain",
      "held_for_drain",
      "held_for_drain",
    ]);
    expect(await workflows(t.db, "telegram:200_:%")).toEqual([]);
    const status = await (await adminCall("GET", "/admin/drain")).json();
    expect(status).toMatchObject({ draining: true, heldInboxRows: 5 });

    // Record insert order independently of DBOS's millisecond tie breaker (QA #27).
    await t.db.sql.unsafe(`
      create table app.enqueue_order (seq serial, workflow_id text);
      create function app.tie_enqueue_times() returns trigger language plpgsql as $$
      begin
        insert into app.enqueue_order(workflow_id) values(new.workflow_uuid);
        new.created_at := 1000;
        return new;
      end $$;
      create trigger tie_enqueue_times before insert on dbos.workflow_status
        for each row when (new.queue_partition_key = 'telegram:2001')
        execute function app.tie_enqueue_times();`);
    const undrain = await adminCall("POST", "/admin/undrain");
    await t.db.sql.unsafe("drop trigger tie_enqueue_times on dbos.workflow_status");
    expect(undrain.status).toBe(200);
    expect(await undrain.json()).toMatchObject({
      enqueued: 4,
      skippedSuppressed: 1,
      skippedHuman: 0,
      drain: { cleared: true },
      draining: false,
      heldInboxRows: 0,
    });

    const conversation = await workflows(t.db, "telegram:2001:%");
    const order = await t.db.sql<
      { id: string }[]
    >`select workflow_id as id from app.enqueue_order order by seq`;
    expect(order.map((w) => w.id)).toEqual([
      "telegram:2001:100",
      "telegram:2001:99",
      "telegram:2001:101",
    ]);
    expect(conversation.map((w) => w.createdAt)).toEqual(["1000", "1000", "1000"]);
    expect(
      conversation.every((w) => w.version === "r-new" && w.partition === "telegram:2001"),
    ).toBe(true);
    expect((await inboxRows(t.db, "2003")).map((r) => r.dispatchState)).toEqual([
      "skipped_suppressed",
      "skipped_suppressed",
    ]);

    // After the flag is cleared, intake dispatches directly again.
    expect((await send(2001, 102, "pesan keempat")).status).toBe(200);
    expect((await inboxRows(t.db, "2001")).at(-1)?.dispatchState).toBe("dispatched");
  });

  it("is idempotent and leaves the flag alone without clearDrain", async () => {
    const flags = createRuntimeFlagsRepo({ sql: t.db.sql });
    await flags.setDrain("r-old");
    expect((await send(2004, 1, "halo")).status).toBe(200);

    const relayed = await runRelay({ sql: t.db.sql, release: "r-old", clearDrain: false });
    expect(relayed).toEqual({ enqueued: 1, skippedSuppressed: 0, skippedHuman: 0 });
    expect(await flags.isDraining()).toBe(true);
    expect(await runRelay({ sql: t.db.sql, release: "r-old", clearDrain: false })).toEqual({
      enqueued: 0,
      skippedSuppressed: 0,
      skippedHuman: 0,
    });
    expect((await workflows(t.db, "telegram:2004:%")).map((w) => w.id)).toEqual([
      "telegram:2004:1",
    ]);
    expect((await adminCall("POST", "/admin/undrain")).status).toBe(200);
    expect(await flags.isDraining()).toBe(false);
  });

  it("stops a blocked relay when a second drain command supersedes it", async () => {
    const flags = createRuntimeFlagsRepo({ sql: t.db.sql });
    await flags.setDrain("r-old");
    expect((await send(2005, 1, "halo")).status).toBe(200);
    let relay: ReturnType<typeof runRelay> | undefined;
    await t.db.sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtext('keel:relay'))`;
      relay = runRelay({ sql: t.db.sql, release: "r-old", clearDrain: true });
      await waitForAdvisoryWaiter(t.db);
      await flags.setDrain("r-old");
    });
    expect(await relay).toMatchObject({
      enqueued: 0,
      drain: { cleared: false, reason: "drain_changed" },
    });
    expect(await flags.isDraining()).toBe(true);
    expect(await workflows(t.db, "telegram:2005:%")).toEqual([]);
    expect((await send(2005, 2, "admin")).status).toBe(200);
    const resumed = await adminCall("POST", "/admin/undrain");
    expect(await resumed.json()).toMatchObject({ enqueued: 0, skippedHuman: 1, draining: false });
  });

  it("reports 409 when the flag could not be cleared", async () => {
    const stuck = createAdminApp({
      sql: t.db.sql,
      release: "r-new",
      token: ADMIN_TOKEN,
      logger: silentLogger,
      relay: async () => ({
        enqueued: 0,
        skippedSuppressed: 0,
        skippedHuman: 0,
        drain: { cleared: false, reason: "held_rows_remain", held: 1 },
      }),
    });
    const response = await stuck.request("/admin/undrain", {
      method: "POST",
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    expect(response.status).toBe(409);
  });
});
