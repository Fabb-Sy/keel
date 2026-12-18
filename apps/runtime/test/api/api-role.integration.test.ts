import { type Config, parseConfig } from "@keel/config";
import { createRuntimeFlagsRepo } from "@keel/db/repos";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADMIN_HOST, startApiRole } from "../../src/roles/api/index.js";
import { createRuntimeServices } from "../../src/services.js";
import { type IntakeTestDb, silentLogger, startIntakeDb, workflows } from "./helpers.js";

const ADMIN_TOKEN = "admin-token-for-tests-0123456789abcdef";

describe("api role listeners", () => {
  let t: IntakeTestDb;
  let config: Config;

  beforeAll(async () => {
    t = await startIntakeDb();
    const parsed = parseConfig({ DATABASE_URL: t.pg.url, KEEL_RELEASE: "r-bind" });
    if (!parsed.ok) throw parsed.error;
    // Port 0 picks a free port; the schema itself requires a real one.
    config = { ...parsed.value, PORT: 0 };
  }, 180_000);

  afterAll(async () => {
    await t?.stop();
  });

  const ctx = () => ({
    config,
    logger: silentLogger,
    db: t.db,
    services: createRuntimeServices({ config, logger: silentLogger, db: t.db, env: {} }),
    isReady: () => true,
  });

  const start = (env: Record<string, string>) =>
    startApiRole(ctx(), { env: { ADMIN_PORT: "0", ADMIN_TOKEN, ...env }, channels: {} });

  it("binds the public API and the admin API to loopback by default", async () => {
    const role = await start({});
    try {
      expect(role.address.address).toBe("127.0.0.1");
      expect(role.adminAddress?.address).toBe(ADMIN_HOST);
      const health = await fetch(`http://127.0.0.1:${role.address.port}/healthz`);
      expect(health.status).toBe(200);
      const admin = await fetch(`http://127.0.0.1:${role.adminAddress?.port}/admin/drain`, {
        headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
      });
      expect(await admin.json()).toMatchObject({ draining: false });
      // Admin routes are not on the public listener; unconfigured channels have no routes.
      expect((await fetch(`http://127.0.0.1:${role.address.port}/admin/drain`)).status).toBe(404);
      expect(
        (await fetch(`http://127.0.0.1:${role.address.port}/webhooks/telegram`, { method: "POST" }))
          .status,
      ).toBe(404);
    } finally {
      await role.stop();
    }
  });

  it("binds the public API to HOST while the admin API stays on loopback", async () => {
    const role = await start({ HOST: "0.0.0.0" });
    try {
      expect(role.address.address).toBe("0.0.0.0");
      expect(role.adminAddress?.address).toBe("127.0.0.1");
    } finally {
      await role.stop();
    }
  });

  it("keeps held messages drained on restart until explicit undrain", async () => {
    const { sql } = t.db;
    const flags = createRuntimeFlagsRepo({ sql });
    await flags.setDrain("r-before");
    await sql`
      insert into app.inbox_events(channel, account_id, event_key, chat_id, conversation_id,
        provider_message_id, sender_id, body, dispatch_state)
      values ('telegram', 'demo', '8801:1', '8801', 'telegram:8801', '1', '8801', 'halo', 'held_for_drain')`;
    const role = await start({});
    try {
      const admin = `http://127.0.0.1:${role.adminAddress?.port}/admin`;
      const headers = { authorization: `Bearer ${ADMIN_TOKEN}` };
      const response = await fetch(`${admin}/drain`, { headers });
      expect(await response.json()).toMatchObject({
        draining: true,
        heldInboxRows: 1,
        blockers: [],
      });
      expect(await workflows(t.db)).toHaveLength(0);
      const undrain = await fetch(`${admin}/undrain`, { method: "POST", headers });
      expect(await undrain.json()).toMatchObject({
        draining: false,
        enqueued: 1,
        blockers: [
          { version: "r-bind", queue: "chat", name: "chatTurn", status: "ENQUEUED", count: 1 },
        ],
      });
    } finally {
      await role.stop();
    }
  });

  it("does not start the admin API without ADMIN_TOKEN", async () => {
    const role = await startApiRole(ctx(), { env: {}, channels: {} });
    try {
      expect(role.adminAddress).toBeUndefined();
    } finally {
      await role.stop();
    }
  });
});
