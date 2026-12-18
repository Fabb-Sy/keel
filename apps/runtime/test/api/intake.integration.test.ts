import { readFileSync } from "node:fs";
import {
  createTelegramChannel,
  createWhatsAppChannel,
  signTelegramCallbackData,
} from "@keel/channels";
import { createSuppressionsRepo } from "@keel/db/repos";
import type { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApiApp } from "../../src/roles/api/app.js";
import { createIntake, lockConversation } from "../../src/roles/api/intake.js";
import {
  type IntakeTestDb,
  inboxRows,
  signWhatsApp,
  silentLogger,
  startIntakeDb,
  TELEGRAM,
  telegramUpdate,
  WHATSAPP,
  waitForAdvisoryWaiter,
  workflows,
} from "./helpers.js";

const STAFF_ID = 900_001;
const PENDING_ID = "6f1c2b9e-1d0a-4c55-9a7e-0c2f3d4e5a6b";

describe("webhook intake against real Postgres and the DBOS enqueue function", () => {
  let t: IntakeTestDb;
  let app: Hono;
  const telegramFetch = vi.fn(
    async () => new Response(JSON.stringify({ ok: true, result: true }), { status: 200 }),
  );

  beforeAll(async () => {
    t = await startIntakeDb();
    const intake = createIntake({
      sql: t.db.sql,
      release: "r-test",
      staffTelegramUserIds: new Set([String(STAFF_ID)]),
    });
    app = createApiApp({
      db: t.db,
      release: "r-test",
      isReady: () => true,
      webhooks: {
        intake,
        logger: silentLogger,
        telegram: createTelegramChannel({ ...TELEGRAM, fetch: telegramFetch }),
        whatsapp: createWhatsAppChannel(WHATSAPP),
      },
    });
  }, 180_000);

  afterAll(async () => {
    await t?.stop();
  });

  const postTelegram = (update: unknown, secret = TELEGRAM.secretToken) =>
    app.request("/webhooks/telegram", {
      method: "POST",
      headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": secret },
      body: JSON.stringify(update),
    });

  it("records a duplicate webhook once and enqueues one chatTurn workflow", async () => {
    const update = telegramUpdate(1001, 42, "Kapan kelas Python mulai?");
    expect((await postTelegram(update)).status).toBe(200);
    expect((await postTelegram(update)).status).toBe(200);

    expect(await inboxRows(t.db, "1001")).toEqual([
      { eventKey: "1001:42", dispatchState: "dispatched", body: "Kapan kelas Python mulai?" },
    ]);
    const [wf, ...rest] = await workflows(t.db, "telegram:1001:%");
    expect(rest).toHaveLength(0);
    expect(wf).toMatchObject({
      id: "telegram:1001:42",
      name: "chatTurn",
      queue: "chat",
      status: "ENQUEUED",
      partition: "telegram:1001",
      version: "r-test",
    });
    const inputs = JSON.parse(wf?.inputs ?? "{}") as { positionalArgs: unknown[] };
    expect(inputs.positionalArgs[0]).toMatchObject({
      channel: "telegram",
      chatId: "1001",
      conversationId: "telegram:1001",
      eventKey: "1001:42",
    });
  });

  it("answers two chats that reuse the same message_id", async () => {
    expect((await postTelegram(telegramUpdate(1011, 42, "Halo"))).status).toBe(200);
    expect((await postTelegram(telegramUpdate(1012, 42, "Halo"))).status).toBe(200);
    expect((await workflows(t.db, "telegram:101_:42")).map((w) => w.id).sort()).toEqual([
      "telegram:1011:42",
      "telegram:1012:42",
    ]);
  });

  it("acknowledges concurrent redeliveries with one inbox insert and one enqueue", async () => {
    const update = telegramUpdate(1020, 1, "Halo");
    const responses = await Promise.all([postTelegram(update), postTelegram(update)]);
    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    expect(await inboxRows(t.db, "1020")).toHaveLength(1);
    expect(await workflows(t.db, "telegram:1020:%")).toHaveLength(1);
  });

  it("sees an opt-out committed while the next message waits for the conversation", async () => {
    let delivery: Promise<Response> | undefined;
    await t.db.sql.begin(async (tx) => {
      await lockConversation(tx, "telegram:1021");
      delivery = Promise.resolve(postTelegram(telegramUpdate(1021, 2, "Halo")));
      await waitForAdvisoryWaiter(t.db);
      await createSuppressionsRepo({ sql: tx }).add({
        channel: "telegram",
        chatId: "1021",
        reason: "opt_out_keyword",
        source: "intake",
      });
    });
    expect((await delivery)?.status).toBe(200);
    expect((await inboxRows(t.db, "1021"))[0]?.dispatchState).toBe("skipped_suppressed");
    expect(await workflows(t.db, "telegram:1021:%")).toEqual([]);
  });

  it("rejects oversized bodies before authentication or parsing", async () => {
    expect(
      (await postTelegram(telegramUpdate(1022, 1, "x".repeat(256 * 1024)), "bad")).status,
    ).toBe(413);
    expect(await inboxRows(t.db, "1022")).toEqual([]);
  });

  it("rejects an invalid signature with 401 and stores nothing", async () => {
    const response = await postTelegram(telegramUpdate(1003, 1, "Halo"), "wrong-secret");
    expect(response.status).toBe(401);
    expect(await inboxRows(t.db, "1003")).toEqual([]);
    expect(await workflows(t.db, "telegram:1003:%")).toEqual([]);
  });

  it("stops enqueueing after an opt-out", async () => {
    expect((await postTelegram(telegramUpdate(1004, 1, "BERHENTI"))).status).toBe(200);
    expect((await postTelegram(telegramUpdate(1004, 2, "Jadwal minggu depan?"))).status).toBe(200);
    expect((await inboxRows(t.db, "1004")).map((r) => r.dispatchState)).toEqual([
      "skipped_suppressed",
      "skipped_suppressed",
    ]);
    const suppressions = await t.db.sql`
      select reason, source from app.suppressions where channel = 'telegram' and chat_id = '1004'`;
    expect(suppressions).toEqual([{ reason: "opt_out_keyword", source: "intake" }]);
    expect(await workflows(t.db, "telegram:1004:%")).toEqual([]);

    // Whole-message matching: this is a question, not an opt-out.
    expect((await postTelegram(telegramUpdate(1005, 1, "jangan berhenti belajar ya"))).status).toBe(
      200,
    );
    expect((await inboxRows(t.db, "1005"))[0]?.dispatchState).toBe("dispatched");
  });

  it("hands the conversation to a human on request and stops enqueueing", async () => {
    expect(
      (await postTelegram(telegramUpdate(1006, 1, "saya mau bicara dengan admin"))).status,
    ).toBe(200);
    expect((await postTelegram(telegramUpdate(1006, 2, "halo?"))).status).toBe(200);
    expect((await inboxRows(t.db, "1006")).map((r) => r.dispatchState)).toEqual([
      "skipped_human",
      "skipped_human",
    ]);
    const [control] = await t.db.sql`
      select mode, set_by as "setBy" from app.conversation_controls
      where conversation_id = 'telegram:1006'`;
    expect(control).toEqual({ mode: "human", setBy: "intake" });
    expect(await workflows(t.db, "telegram:1006:%")).toEqual([]);
  });

  it("splits a batched WhatsApp payload into messages and status receipts", async () => {
    const fixture = readFileSync(
      new URL("../../../../packages/channels/test/fixtures/whatsapp-batch.json", import.meta.url),
      "utf8",
    );
    const post = (body: string, signature = signWhatsApp(body)) =>
      app.request("/webhooks/whatsapp", {
        method: "POST",
        headers: { "content-type": "application/json", "x-hub-signature-256": signature },
        body,
      });

    expect((await post(fixture, "sha256=00")).status).toBe(401);
    expect((await post(`${fixture} `, signWhatsApp(fixture))).status).toBe(401);
    expect(await t.db.sql`select 1 from app.inbox_events where channel = 'whatsapp'`).toHaveLength(
      0,
    );
    expect(await t.db.sql`select 1 from app.status_events where channel = 'whatsapp'`).toHaveLength(
      0,
    );
    expect(await workflows(t.db, "whatsapp:%")).toHaveLength(0);
    expect((await post(fixture)).status).toBe(200);
    expect((await post(fixture)).status).toBe(200); // redelivery

    const wfs = await workflows(t.db, "whatsapp:%");
    expect(wfs.map((w) => [w.id.split(":").slice(0, 2).join(":"), w.partition])).toEqual([
      ["whatsapp:6281200001001", "whatsapp:6281200001001"],
      ["whatsapp:6281200001002", "whatsapp:6281200001002"],
    ]);
    const [inbox] = await t.db.sql<{ n: number }[]>`
      select count(*)::int as n from app.inbox_events where channel = 'whatsapp'`;
    expect(inbox?.n).toBe(2);
    const timestamps = await t.db.sql`
      select payload->>'providerReceivedAt' as at from app.inbox_events
      where channel = 'whatsapp' order by chat_id`;
    expect(timestamps).toEqual(
      [1765945200, 1765945260].map((seconds) => ({
        at: new Date(seconds * 1000).toISOString(),
      })),
    );
    const [statuses] = await t.db.sql<{ n: number }[]>`
      select count(*)::int as n from app.status_events where channel = 'whatsapp'`;
    expect(statuses?.n).toBeGreaterThanOrEqual(3);
  });

  it("answers the WhatsApp verification challenge only with the right token", async () => {
    const ok = await app.request(
      `/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=${WHATSAPP.verifyToken}&hub.challenge=12345`,
    );
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe("12345");
    const bad = await app.request(
      "/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=12345",
    );
    expect(bad.status).toBe(403);
  });

  it("rolls back the enqueue together with the inbox row when the transaction fails", async () => {
    // A deferred constraint trigger fails the commit after the enqueue already ran.
    await t.db.sql.unsafe(`
      create function app.fail_commit() returns trigger language plpgsql as $$
      begin raise exception 'forced commit failure'; end $$;
      create constraint trigger fail_commit after insert on app.inbox_events
        deferrable initially deferred for each row
        when (new.chat_id = '1007') execute function app.fail_commit();`);
    try {
      const update = telegramUpdate(1007, 1, "Halo");
      expect((await postTelegram(update)).status).toBe(500);
      expect(await inboxRows(t.db, "1007")).toEqual([]);
      expect(await workflows(t.db, "telegram:1007:%")).toEqual([]);

      await t.db.sql.unsafe("drop trigger fail_commit on app.inbox_events");
      expect((await postTelegram(update)).status).toBe(200);
      expect((await workflows(t.db, "telegram:1007:%")).map((w) => w.id)).toEqual([
        "telegram:1007:1",
      ]);
    } finally {
      await t.db.sql.unsafe(`
        drop trigger if exists fail_commit on app.inbox_events;
        drop function if exists app.fail_commit();`);
    }
  });

  describe("staff approval buttons", () => {
    const press = (
      callbackId: string,
      fromId: number,
      payload = `approve:${PENDING_ID}`,
      secret = TELEGRAM.callbackSecret,
    ) =>
      postTelegram({
        update_id: 99,
        callback_query: {
          id: callbackId,
          from: { id: fromId, is_bot: false, first_name: "Staff" },
          message: { message_id: 500, date: 1_765_945_200, chat: { id: -100777, type: "group" } },
          data: signTelegramCallbackData(payload, secret),
        },
      });

    const answered = () =>
      telegramFetch.mock.calls.map((call) => {
        const init = (call as unknown[])[1] as { body: string };
        return JSON.parse(init.body) as { callback_query_id: string; text?: string };
      });

    it("drops a callback signed with the webhook key", async () => {
      telegramFetch.mockClear();
      expect((await press("forged", STAFF_ID, undefined, TELEGRAM.secretToken)).status).toBe(200);
      expect(
        await t.db.sql`select 1 from app.inbox_events where event_key = '-100777:cb-forged'`,
      ).toHaveLength(0);
      expect(telegramFetch).not.toHaveBeenCalled();
    });

    it("never answers a callback when the enqueue transaction fails at commit", async () => {
      telegramFetch.mockClear();
      await t.db.sql.unsafe(`
        create function app.fail_button() returns trigger language plpgsql as $$
        begin raise exception 'forced commit failure'; end $$;
        create constraint trigger fail_button after insert on app.inbox_events
          deferrable initially deferred for each row
          when (new.provider_message_id = 'cb-fail') execute function app.fail_button();`);
      try {
        expect((await press("fail", STAFF_ID, `reject:${PENDING_ID}`)).status).toBe(500);
        expect(telegramFetch).not.toHaveBeenCalled();
        expect(await workflows(t.db, `pending:${PENDING_ID}:reject`)).toHaveLength(0);
      } finally {
        await t.db.sql.unsafe(`drop trigger fail_button on app.inbox_events;
          drop function app.fail_button();`);
      }
    });

    it("enqueues one pendingTransition for a double press by staff", async () => {
      telegramFetch.mockClear();
      expect((await press("cbq-1", STAFF_ID)).status).toBe(200);
      expect((await press("cbq-2", STAFF_ID)).status).toBe(200);

      const wfs = await workflows(t.db, "pending:%");
      expect(wfs).toHaveLength(1);
      expect(wfs[0]).toMatchObject({
        id: `pending:${PENDING_ID}:approve`,
        name: "pendingTransition",
        queue: "pending",
        version: "r-test",
      });
      expect(JSON.parse(wfs[0]?.inputs ?? "{}").positionalArgs[0]).toMatchObject({
        pendingActionId: PENDING_ID,
        transition: "approve",
        actor: String(STAFF_ID),
      });
      expect(answered().map((a) => a.callback_query_id)).toEqual(["cbq-1", "cbq-2"]);
    });

    it("refuses a press by someone who is not staff", async () => {
      telegramFetch.mockClear();
      expect((await press("cbq-3", 123, `reject:${PENDING_ID}`)).status).toBe(200);
      expect(await workflows(t.db, `pending:${PENDING_ID}:reject`)).toEqual([]);
      expect(answered()).toEqual([
        { callback_query_id: "cbq-3", text: "You are not allowed to approve this." },
      ]);
    });
  });
});
