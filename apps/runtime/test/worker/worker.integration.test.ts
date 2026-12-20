import { randomUUID } from "node:crypto";
import { DBOS, Error as DBOSErrors } from "@dbos-inc/dbos-sdk";
import { createWebChatChannel } from "@keel/channels";
import { loadConfig, parseConfig } from "@keel/config";
import {
  type ChannelKind,
  eventKey,
  OutboxKey,
  ProviderMessageId,
  RetryableError,
} from "@keel/core";
import { createDb, type DbClient, runMigrations, sourceMigrationsFolder } from "@keel/db";
import {
  conversationIdFor,
  createConversationControlsRepo,
  createInboxRepo,
  createOutboxRepo,
  createPendingActionsRepo,
  createRuntimeFlagsRepo,
  createStatusEventsRepo,
  type PgOutboxRepo,
} from "@keel/db/repos";
import { createLogger } from "@keel/observability";
import { startTestPostgres, type TestPostgres } from "@keel/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CHAT_QUEUE,
  CHAT_TURN_WORKFLOW,
  chatTurnWorkflowId,
  enqueueWorkflow,
} from "../../src/roles/api/workflows.js";
import {
  type AgentRunner,
  type AgentTurnOutcome,
  ClaimReleasedError,
  configureDbos,
  createReconciler,
  createSender,
  createWorkerDeps,
  registerQueues,
  registerWorkerWorkflows,
  SEND_STEP_CONFIG,
  type SendResult,
  shouldRetrySend,
  type WorkerWorkflows,
} from "../../src/roles/worker/index.js";
import type { WorkerWorkflowDeps } from "../../src/roles/worker/workflows.js";
import { createRuntimeServices } from "../../src/services.js";
import { createFakeChannel, createFakeFlags, createRecordingNotifier, newChatId } from "./fakes.js";

// Real PostgreSQL 18 (TEST_DATABASE_URL or Testcontainers) and a real DBOS executor.
const logger = createLogger({ level: "silent" });
const FAST_SEND = { ...SEND_STEP_CONFIG, intervalSeconds: 0.05, backoffRate: 1 };
const STAFF_CHAT = "-1009990001";

describe("worker role: send protocol, guards, workflows (DBOS + Postgres)", () => {
  let pg: TestPostgres;
  let db: DbClient;
  let outbox: PgOutboxRepo;
  let deps: WorkerWorkflowDeps;
  let workflows: WorkerWorkflows;
  let sendWorkflow: (key: string) => Promise<SendResult>;
  let sendWithBrokenRelease: (key: string) => Promise<SendResult>;
  const telegram = createFakeChannel("telegram");
  const whatsapp = createFakeChannel("whatsapp", { serviceWindow: true });
  const { flags, state: flagState } = createFakeFlags();
  const { notifier, alerts } = createRecordingNotifier();
  const budget = { proactiveExhausted: false };
  const privacy = {
    dataClass: "synthetic" as "synthetic" | "real",
    whatsappMode: "test" as "test" | "production",
    allowTrainingProviders: false,
  };
  let agentOutcome: (text: string) => AgentTurnOutcome = (text) => ({
    kind: "reply",
    agent: "support",
    text: `Balasan untuk: ${text}`,
  });
  const agentRunner: AgentRunner = { run: async ({ turn }) => agentOutcome(turn.text) };

  beforeAll(async () => {
    pg = await startTestPostgres();
    await runMigrations(pg.url, sourceMigrationsFolder);
    db = createDb(pg.url, { max: 6 });
    outbox = createOutboxRepo({ db: db.db });

    configureDbos({ databaseUrl: pg.url, release: "test-release", logger });
    deps = createWorkerDeps({
      db,
      services: {
        channels: { telegram: telegram.channel, whatsapp: whatsapp.channel },
        agentRunner,
        notifier,
        staffChatId: STAFF_CHAT,
        flags,
        budgetExhausted: async () => budget.proactiveExhausted,
        proactiveEligibility: async () => null,
      },
      privacy,
      logger,
    });
    workflows = registerWorkerWorkflows(deps);
    sendWorkflow = DBOS.registerWorkflow(
      async (key: string) => deps.sender.send(OutboxKey(key), FAST_SEND),
      { name: "testSend" },
    );
    // Same protocol, but the claim release fails as if the database went down mid-attempt.
    const brokenRelease = createSender({
      ...senderDeps(),
      outbox: {
        ...outbox,
        release: async () => {
          throw new Error("database down");
        },
      },
    });
    sendWithBrokenRelease = DBOS.registerWorkflow(
      async (key: string) => brokenRelease.send(OutboxKey(key), FAST_SEND),
      { name: "testSendBrokenRelease" },
    );
    await DBOS.launch();
    await registerQueues();
  }, 240_000);

  afterAll(async () => {
    await DBOS.shutdown();
    await db?.close();
    await pg?.stop();
  }, 60_000);

  beforeEach(() => {
    flagState.outbound = true;
    flagState.draining = false;
    flagState.agentsOff.clear();
    budget.proactiveExhausted = false;
    privacy.dataClass = "synthetic";
    privacy.whatsappMode = "test";
    privacy.allowTrainingProviders = false;
    whatsapp.setWindowOpen(true);
    alerts.length = 0;
    agentOutcome = (text) => ({ kind: "reply", agent: "support", text: `Balasan untuk: ${text}` });
  });

  const enqueueReply = async (
    chatId: string,
    channel: ChannelKind = "telegram",
    purpose = "support:reply",
  ) => {
    const key = OutboxKey(`reply:${randomUUID()}`);
    await outbox.enqueue({
      key,
      channel,
      chatId,
      body: "Kelas Python dimulai Senin pukul 19.00 WIB.",
      purpose,
      conversationId: conversationIdFor(channel, chatId),
    });
    return key;
  };

  const runSend = (key: OutboxKey) =>
    DBOS.startWorkflow(sendWorkflow)(key).then((handle) => handle.getResult());

  describe("RND 6.2 single-call tests (calls counted at the fake provider)", () => {
    it("a crash after a committed claim never starts a provider call on replay", async () => {
      const chatId = newChatId();
      const key = await enqueueReply(chatId);
      const attempt = randomUUID();
      await outbox.claim(key, attempt);
      expect(await runSend(key)).toMatchObject({ state: "sending", claimed: false });
      await reconcilerAt(Date.now() + 180_000).runOnce();
      expect(await runSend(key)).toMatchObject({ state: "unknown", claimed: false });
      expect(telegram.callsFor(chatId)).toBe(0);
    });

    it("persists a long retry_after and fences duplicate sends until the sweep", async () => {
      const chatId = newChatId();
      const key = await enqueueReply(chatId);
      telegram.script(chatId, ["rate_limit", "ok"]);
      expect(await runSend(key)).toMatchObject({ state: "pending", reason: "deferred" });
      expect((await runSend(key)).claimed).toBe(false);
      expect(telegram.callsFor(chatId)).toBe(1);
      const [row] = await db.sql<{ id: string }[]>`select id from app.pending_actions
        where kind='send_retry' and subject_ref=${key} and deadline_at > now() + interval '1 minute'`;
      if (!row) throw new Error("missing retry");
      expect(await deps.pending.transition(row.id, "approve")).toBeNull();
      expect(await deps.pending.transition(row.id, "expire")).toBeNull();
      await db.sql`update app.pending_actions set deadline_at=now()-interval '1 second' where id=${row.id}`;
      await (await DBOS.startWorkflow(workflows.sweep)(new Date(), null)).getResult();
      expect(await DBOS.retrieveWorkflow(`pending:${row.id}:expire`).getResult()).toMatchObject({
        status: "resumed",
        send: { state: "sent" },
      });
      expect(telegram.reachedFor(chatId)).toBe(1);
    });

    it("overlapping workers deliver one copy", async () => {
      const chatId = newChatId();
      const key = await enqueueReply(chatId);
      const sends = await Promise.all([runSend(key), runSend(key), runSend(key)]);
      expect(sends.filter((result) => result.claimed)).toHaveLength(1);
      expect(telegram.reachedFor(chatId)).toBe(1);
    });

    it("a stalled guard loses its claim when the reconciler takes over", async () => {
      const chatId = newChatId();
      const key = await enqueueReply(chatId);
      const sender = createSender({
        ...senderDeps(),
        guards: {
          ...deps.guards,
          async check() {
            await reconcilerAt(Date.now() + 180_000).runOnce();
            return { ok: true };
          },
        },
      });
      expect(await sender.attempt(key)).toMatchObject({ state: "unknown", claimed: false });
      expect(telegram.callsFor(chatId)).toBe(0);
    });

    it("1. lost response with retries enabled: at most one call, final state unknown", async () => {
      const chatId = newChatId();
      telegram.script(chatId, ["timeout"]);
      const key = await enqueueReply(chatId);
      const result = await runSend(key);
      expect(result).toMatchObject({ state: "unknown", reason: "ambiguous:response_timeout" });
      expect(telegram.callsFor(chatId)).toBe(1);
      expect((await outbox.get(key))?.state).toBe("unknown");
    });

    it("2. process killed right after the provider accepts: at most one call", async () => {
      const chatId = newChatId();
      const key = await enqueueReply(chatId);
      // The process "dies" between the provider accepting and the sent write.
      const dying: PgOutboxRepo = {
        ...outbox,
        markSent: async () => {
          throw new Error("simulated process kill");
        },
      };
      const crashed = createSender({ ...senderDeps(), outbox: dying });
      await expect(crashed.attempt(key)).rejects.toThrow("simulated process kill");
      expect((await outbox.get(key))?.state).toBe("sending");

      // Recovery re-runs the step: the claim finds the row taken, so nothing is resent.
      const recovered = await deps.sender.attempt(key);
      expect(recovered).toMatchObject({ claimed: false, state: "sending" });
      expect(telegram.reachedFor(chatId)).toBe(1);

      const later = reconcilerAt(Date.now() + 3 * 60_000);
      await later.runOnce();
      expect((await outbox.get(key))?.state).toBe("unknown");
      expect(telegram.reachedFor(chatId)).toBe(1);
    });

    it("3. a plain programmer error inside the step is not retried", async () => {
      const chatId = newChatId();
      telegram.script(chatId, ["type_error"]);
      const key = await enqueueReply(chatId);
      await expect(runSend(key)).rejects.toThrow("cannot read properties of undefined");
      expect(telegram.callsFor(chatId)).toBe(1);
      expect((await outbox.get(key))?.state).toBe("unknown");
    });

    it("4. connection refused, then success: exactly one call reaches the provider, final sent", async () => {
      const chatId = newChatId();
      telegram.script(chatId, ["refused", "ok"]);
      const key = await enqueueReply(chatId);
      const result = await runSend(key);
      expect(result.state).toBe("sent");
      expect(telegram.callsFor(chatId)).toBe(2);
      expect(telegram.reachedFor(chatId)).toBe(1);
      const row = await outbox.get(key);
      expect(row?.state).toBe("sent");
      expect(row?.providerMessageId).toMatch(/^telegram-/);
    });

    it("5. a pre-send failure whose release fails: no second call, reconciler routes it to unknown", async () => {
      const chatId = newChatId();
      telegram.script(chatId, ["refused", "ok"]);
      const key = await enqueueReply(chatId);
      const result = await DBOS.startWorkflow(sendWithBrokenRelease)(key).then((handle) =>
        handle.getResult(),
      );
      expect(result).toMatchObject({ state: "sending", reason: "claim_release_failed" });
      expect(telegram.callsFor(chatId)).toBe(1);
      expect(telegram.reachedFor(chatId)).toBe(0);

      await reconcilerAt(Date.now() + 3 * 60_000).runOnce();
      expect((await outbox.get(key))?.state).toBe("unknown");
    });

    it("6. a DBOS step timeout is never retried by the send predicate", () => {
      expect(shouldRetrySend(new DBOSErrors.DBOSStepTimeoutError("send", 1000))).toBe(false);
      expect(shouldRetrySend(new RetryableError("refused"))).toBe(false);
      expect(shouldRetrySend(new ClaimReleasedError("released"))).toBe(true);
      expect(shouldRetrySend(new TypeError("bug"))).toBe(false);
    });

    it("a 5xx is ambiguous: one call, unknown, no retry", async () => {
      const chatId = newChatId();
      telegram.script(chatId, ["http_5xx", "ok"]);
      const key = await enqueueReply(chatId);
      expect(await runSend(key)).toMatchObject({ state: "unknown", reason: "ambiguous:http_5xx" });
      expect(telegram.callsFor(chatId)).toBe(1);
    });

    it("a definite rejection fails the row without retrying", async () => {
      const chatId = newChatId();
      telegram.script(chatId, ["reject"]);
      const key = await enqueueReply(chatId);
      expect(await runSend(key)).toMatchObject({
        state: "failed",
        reason: "rejected:chat_not_found",
      });
      expect(telegram.callsFor(chatId)).toBe(1);
    });

    it("pre-send retries exhausted: failed with pre_send_retries_exhausted, staff told, nothing sent", async () => {
      const chatId = newChatId();
      telegram.script(chatId, ["refused"]);
      const key = await enqueueReply(chatId);
      expect(await runSend(key)).toMatchObject({
        state: "failed",
        reason: "pre_send_retries_exhausted",
      });
      expect(telegram.callsFor(chatId)).toBe(3);
      expect(telegram.reachedFor(chatId)).toBe(0);
      expect((await outbox.get(key))?.reason).toBe("pre_send_retries_exhausted");
      expect(alerts).toContainEqual(expect.objectContaining({ kind: "send_failed", ref: key }));
    }, 30_000);

    it("a sent row is never sent twice", async () => {
      const chatId = newChatId();
      const key = await enqueueReply(chatId);
      expect((await runSend(key)).state).toBe("sent");
      expect(await runSend(key)).toMatchObject({ state: "sent", claimed: false });
      expect(telegram.callsFor(chatId)).toBe(1);
    });
  });

  describe("dispatch guards: cancellation is persisted with a reason and nothing is sent", () => {
    const expectCancelled = async (
      key: OutboxKey,
      chatId: string,
      reason: string,
      fake = telegram,
    ) => {
      expect(await runSend(key)).toMatchObject({ state: "cancelled", reason });
      const row = await outbox.get(key);
      expect(row).toMatchObject({ state: "cancelled", reason });
      expect(fake.callsFor(chatId)).toBe(0);
    };

    it("reads the switch after claim even with a warm API cache", async () => {
      const chatId = newChatId();
      const parsed = parseConfig({ DATABASE_URL: pg.url, OUTBOUND_ENABLED: "true" });
      if (!parsed.ok) throw parsed.error;
      const services = createRuntimeServices({ db, config: parsed.value, logger, env: {} });
      const flagsRepo = createRuntimeFlagsRepo({ sql: db.sql });
      expect(await services.flags.outboundEnabled("support")).toBe(true);
      const guards = createWorkerDeps({
        db,
        services: { ...services.worker, channels: { telegram: telegram.channel } },
        logger,
        privacy,
      }).guards;
      const sender = createSender({
        ...senderDeps(),
        guards,
        outbox: {
          ...outbox,
          async claim(key, id) {
            const row = await outbox.claim(key, id);
            expect((await outbox.get(key))?.state).toBe("sending");
            await flagsRepo.set("outbound_enabled:support", false, null);
            return row;
          },
        },
      });
      try {
        expect(await sender.attempt(await enqueueReply(chatId))).toMatchObject({
          state: "cancelled",
          reason: "outbound_disabled",
        });
        expect(telegram.callsFor(chatId)).toBe(0);
      } finally {
        await flagsRepo.set("outbound_enabled:support", true, null);
      }
    });

    it("cancels a schedule when the original verified chat is reassigned", async () => {
      const chatId = newChatId();
      const studentId = randomUUID();
      await db.sql`insert into sis.students (id,full_name,is_adult,telegram_chat_id,contact_verified_at)
        values (${studentId},'Demo Student 0001',true,${chatId},now())`;
      const purpose = `support:schedule:${studentId}`;
      expect(await runSend(await enqueueReply(chatId, "telegram", purpose))).toMatchObject({
        state: "sent",
      });
      const pending = await enqueueReply(chatId, "telegram", purpose);
      await db.sql`update sis.students set telegram_chat_id = null where id = ${studentId}`;
      await db.sql`insert into sis.students (full_name,is_adult,telegram_chat_id,contact_verified_at)
        values ('Demo Student 0002',true,${chatId},now())`;
      expect(await runSend(pending)).toMatchObject({
        state: "cancelled",
        reason: "binding_changed",
      });
      expect(telegram.callsFor(chatId)).toBe(1);
    });

    it("refuses proactive outreach without a current eligibility decision", async () => {
      const chatId = newChatId();
      const worker = createWorkerDeps({
        db,
        privacy,
        logger,
        services: {
          agentRunner,
          notifier,
          flags,
          channels: { telegram: telegram.channel },
          budgetExhausted: async () => false,
        },
      });
      const key = await enqueueReply(chatId, "telegram", "retention:checkin");
      expect(await worker.sender.attempt(key)).toMatchObject({
        state: "cancelled",
        reason: "eligibility_unverified",
      });
      expect(telegram.callsFor(chatId)).toBe(0);
    });

    it("persists a known non-send when guard storage fails", async () => {
      const chatId = newChatId();
      const key = await enqueueReply(chatId);
      const sender = createSender({
        ...senderDeps(),
        guards: {
          ...deps.guards,
          async check() {
            throw new Error("database unavailable");
          },
        },
      });
      await sender.attempt(key);
      expect(await outbox.get(key)).toMatchObject({
        state: "cancelled",
        reason: "guard_unavailable",
      });
      expect(telegram.callsFor(chatId)).toBe(0);
    });

    it("checks takeover even when an approval draft omitted the conversation id", async () => {
      const chatId = newChatId();
      const key = OutboxKey(`approval:${randomUUID()}`);
      await outbox.enqueue({
        key,
        channel: "telegram",
        chatId,
        body: "Demo Academy",
        purpose: "retention:checkin",
      });
      await db.sql`insert into app.conversation_controls (conversation_id,channel,chat_id,mode)
        values (${conversationIdFor("telegram", chatId)},'telegram',${chatId},'human')`;
      await expectCancelled(key, chatId, "human_control");
    });

    it("uses the provider time for the 24 h WhatsApp window", async () => {
      const chatId = newChatId();
      const config = parseConfig({
        DATABASE_URL: pg.url,
        WHATSAPP_PHONE_NUMBER_ID: "101",
        WHATSAPP_MODE: "production",
        WHATSAPP_ACCESS_TOKEN: "fixture",
        WHATSAPP_APP_SECRET: "fixture",
      });
      if (!config.ok) throw config.error;
      const wa = createRuntimeServices({ db, config: config.value, logger, env: {} }).channels
        .whatsapp;
      expect((await wa?.serviceWindow(chatId))?.open).toBe(false);
      const receive = async (hours: number) =>
        createInboxRepo({ sql: db.sql }).record(
          {
            type: "message",
            channel: "whatsapp",
            accountId: "101",
            chatId,
            providerMessageId: ProviderMessageId(String(hours)),
            eventKey: eventKey({ chatId, messageId: String(hours) }),
            receivedAt: new Date(Date.now() - hours * 3600_000),
            senderId: chatId,
            text: "test",
          },
          "dispatched",
        );
      await receive(25);
      expect((await wa?.serviceWindow(chatId))?.open).toBe(false);
      await receive(23);
      expect((await wa?.serviceWindow(chatId))?.open).toBe(true);
    });

    it("suppressed recipient (opted out while the reply was generated)", async () => {
      const chatId = newChatId();
      const key = await enqueueReply(chatId);
      await db.sql`insert into app.suppressions (channel, chat_id, reason, source)
                   values ('telegram', ${chatId}, 'opt_out_keyword', 'intake')`;
      await expectCancelled(key, chatId, "suppressed");
    });

    it("conversation under human control", async () => {
      const chatId = newChatId();
      const key = await enqueueReply(chatId);
      await db.sql`insert into app.conversation_controls (conversation_id, channel, chat_id, mode)
                   values (${conversationIdFor("telegram", chatId)}, 'telegram', ${chatId}, 'human')`;
      await expectCancelled(key, chatId, "human_control");
    });

    it("global and per-agent outbound switches", async () => {
      const chatId = newChatId();
      flagState.outbound = false;
      await expectCancelled(await enqueueReply(chatId), chatId, "outbound_disabled");
      flagState.outbound = true;
      flagState.agentsOff.add("retention");
      await expectCancelled(
        await enqueueReply(chatId, "telegram", "retention:checkin"),
        chatId,
        "outbound_disabled",
      );
      expect((await runSend(await enqueueReply(chatId))).state).toBe("sent");
    });

    it("service window closed (WhatsApp 24 h window)", async () => {
      const chatId = newChatId();
      whatsapp.setWindowOpen(false);
      await expectCancelled(
        await enqueueReply(chatId, "whatsapp"),
        chatId,
        "outside_service_window",
        whatsapp,
      );
    });

    it("budget hard stop cancels proactive sends but not direct replies", async () => {
      const chatId = newChatId();
      budget.proactiveExhausted = true;
      await expectCancelled(
        await enqueueReply(chatId, "telegram", "retention:checkin"),
        chatId,
        "budget_exhausted",
      );
      expect((await runSend(await enqueueReply(chatId))).state).toBe("sent");
    });

    it("training policy inconsistent with real data", async () => {
      const chatId = newChatId();
      privacy.dataClass = "real";
      privacy.allowTrainingProviders = true;
      await expectCancelled(await enqueueReply(chatId), chatId, "training_policy");
    });
  });

  describe("chatTurn workflow (enqueued with SQL exactly as intake does)", () => {
    const receive = async (chatId: string, messageId: string, text: string) => {
      const inbox = createInboxRepo({ sql: db.sql });
      const key = eventKey({ chatId, messageId });
      const inserted = await inbox.insert({
        channel: "telegram",
        accountId: "bot",
        eventKey: key,
        chatId,
        conversationId: conversationIdFor("telegram", chatId),
        providerMessageId: messageId,
        senderId: chatId,
        body: text,
        dispatchState: "dispatched",
      });
      if (inserted.status !== "inserted") throw new Error("duplicate in test");
      return { id: inserted.id, key };
    };

    const enqueueTurn = async (chatId: string, event: { id: string; key: string }) => {
      const workflowId = chatTurnWorkflowId("telegram", event.key);
      await enqueueWorkflow(db.sql, {
        workflowName: CHAT_TURN_WORKFLOW,
        queueName: CHAT_QUEUE,
        workflowId,
        appVersion: "test-release",
        partitionKey: conversationIdFor("telegram", chatId),
        input: {
          inboxEventId: event.id,
          channel: "telegram",
          accountId: "bot",
          chatId,
          conversationId: conversationIdFor("telegram", chatId),
          eventKey: event.key,
        },
      });
      return workflowId;
    };

    it("keeps deterministic routes when keyless, logs it once and fails on a missing primary", async () => {
      const lines: string[] = [];
      const log = createLogger(
        { level: "info" },
        {
          write(line) {
            lines.push(line);
          },
        },
      );
      const services = (settings: Record<string, string>) =>
        createRuntimeServices({
          db,
          config: loadConfig({ DATABASE_URL: pg.url, ...settings }),
          logger: log,
          env: {},
        });
      const chatId = newChatId();
      await receive(chatId, "54", "Saya mau refund Demo Student 0022");
      const turn = await deps.turns.nextUnanswered(conversationIdFor("telegram", chatId));
      if (!turn) throw new Error("missing turn");
      const run = (runtime: ReturnType<typeof services>) =>
        runtime.worker.agentRunner.run({ turn, signal: new AbortController().signal });
      const keyless = services({});
      expect(await run(keyless)).toMatchObject({ kind: "handoff", reason: "refund_request" });
      expect(await run(keyless)).toMatchObject({ kind: "handoff", reason: "refund_request" });
      expect(() => services({ GROQ_API_KEY: "test-only" })).toThrow(/LLM_DEFAULT_MODEL/);
      const configured = services({
        GOOGLE_GENERATIVE_AI_API_KEY: "test-only",
        LLM_ALLOW_TRAINING_PROVIDERS: "true",
      });
      expect(configured.llm?.config.routes.fallback).toBeUndefined();
      expect(await run(configured)).toMatchObject({ kind: "handoff", reason: "refund_request" });
      expect(lines.filter((line) => line.includes('"agentRunner":"support-offline"'))).toHaveLength(
        1,
      );
      expect(lines.join("")).not.toMatch(/Demo Student 0022|test-only/);
    });

    it("ignores approval inbox rows and concurrent duplicate enqueues", async () => {
      const chatId = newChatId();
      const button = await receive(chatId, "cb-1", "button");
      await db.sql`update app.inbox_events set payload = '{"kind":"approval"}'::jsonb where id = ${button.id}`;
      const event = await receive(chatId, "1", "question");
      const [id] = await Promise.all([enqueueTurn(chatId, event), enqueueTurn(chatId, event)]);
      expect(await DBOS.retrieveWorkflow(id).getResult()).toMatchObject({
        status: "replied",
        inboxEventId: event.id,
      });
      expect(telegram.callsFor(chatId)).toBe(1);
      expect(await deps.turns.nextUnanswered(conversationIdFor("telegram", chatId))).toBeNull();
    });

    it("answers one inbound message once, through the outbox", async () => {
      const chatId = newChatId();
      const event = await receive(chatId, "10", "Kapan kelas Python mulai?");
      const id = await enqueueTurn(chatId, event);
      const result = await DBOS.retrieveWorkflow(id).getResult();
      expect(result).toMatchObject({ status: "replied", send: { state: "sent" } });
      const row = await outbox.get(OutboxKey(`reply:${event.id}`));
      expect(row).toMatchObject({ state: "sent", purpose: "support:reply" });
      expect(row?.body).toBe("Balasan untuk: Kapan kelas Python mulai?");
      expect(telegram.callsFor(chatId)).toBe(1);

      // A duplicate enqueue with the same workflow id does not answer again.
      await enqueueTurn(chatId, event);
      await DBOS.retrieveWorkflow(id).getResult();
      expect(telegram.callsFor(chatId)).toBe(1);
    });

    it("replies follow inbox order even when the newer message is enqueued first", async () => {
      const chatId = newChatId();
      const first = await receive(chatId, "20", "pesan pertama");
      const second = await receive(chatId, "21", "pesan kedua");
      const idSecond = await enqueueTurn(chatId, second);
      const idFirst = await enqueueTurn(chatId, first);
      await DBOS.retrieveWorkflow(idSecond).getResult();
      await DBOS.retrieveWorkflow(idFirst).getResult();
      const texts = telegram.calls
        .filter((call) => call.chatId === chatId)
        .map((call) => call.text);
      expect(texts).toEqual(["Balasan untuk: pesan pertama", "Balasan untuk: pesan kedua"]);
    });

    it("skips the agent for a suppressed conversation and marks the turn handled", async () => {
      const chatId = newChatId();
      let ran = false;
      agentOutcome = () => {
        ran = true;
        return { kind: "reply", agent: "support", text: "x" };
      };
      await db.sql`insert into app.suppressions (channel, chat_id, reason, source)
                   values ('telegram', ${chatId}, 'opt_out_keyword', 'intake')`;
      const event = await receive(chatId, "30", "STOP");
      const result = await DBOS.retrieveWorkflow(await enqueueTurn(chatId, event)).getResult();
      expect(result).toMatchObject({ status: "skipped", reason: "suppressed" });
      expect(ran).toBe(false);
      expect((await outbox.get(OutboxKey(`reply:${event.id}`)))?.state).toBe("cancelled");
    });

    const modeOf = async (chatId: string) =>
      createConversationControlsRepo({ sql: db.sql }).getMode(
        conversationIdFor("telegram", chatId),
      );

    it("hands off without text: staff alerted, nothing sent, human control", async () => {
      const chatId = newChatId();
      agentOutcome = () => ({ kind: "handoff", agent: "support", reason: "dispute" });
      const event = await receive(chatId, "40", "Saya mau komplain tagihan");
      const result = await DBOS.retrieveWorkflow(await enqueueTurn(chatId, event)).getResult();
      expect(result).toMatchObject({ status: "handoff", reason: "dispute" });
      expect(alerts).toContainEqual(expect.objectContaining({ kind: "handoff", ref: event.id }));
      expect(telegram.callsFor(chatId)).toBe(0);
      expect(await modeOf(chatId)).toBe("human");
    });

    it("takes over and sends one handoff notice and one staff alert", async () => {
      const chatId = newChatId();
      agentOutcome = () => ({
        kind: "handoff",
        agent: "support",
        reason: "refund_request",
        escalation: "ESC-REFUND",
        text: "Baik, saya teruskan ke staf Demo Academy.",
      });
      const event = await receive(chatId, "50", "refund");
      const result = await DBOS.retrieveWorkflow(await enqueueTurn(chatId, event)).getResult();
      expect(result).toMatchObject({ status: "handoff", send: { state: "sent" } });
      expect(telegram.callsFor(chatId)).toBe(1);
      expect(await modeOf(chatId)).toBe("human");
      const row = await db.sql<{ state: string; body: string; purpose: string; chatId: string }[]>`
        select state, body, purpose, chat_id as "chatId" from app.outbox_messages
        where key = ${`staff:handoff:${event.id}`}`;
      expect(row).toEqual([
        {
          state: "sent",
          purpose: "staff:alert",
          chatId: STAFF_CHAT,
          body: expect.stringContaining("refund_request, ESC-REFUND"),
        },
      ]);

      // The next message in the taken-over conversation is not answered by the agent.
      let ran = false;
      agentOutcome = () => {
        ran = true;
        return { kind: "reply", agent: "support", text: "x" };
      };
      const next = await receive(chatId, "51", "halo?");
      const skipped = await DBOS.retrieveWorkflow(await enqueueTurn(chatId, next)).getResult();
      expect(skipped).toMatchObject({ status: "skipped", reason: "human_control" });
      expect(ran).toBe(false);
    }, 30_000);

    it("survives lost checkpoints before and after the handoff send", async () => {
      const chatId = newChatId();
      const event = await receive(chatId, "52", "refund");
      const key = OutboxKey(`reply:${event.id}`);
      const notice = {
        channel: "telegram" as const,
        chatId,
        conversationId: conversationIdFor("telegram", chatId),
        key,
        body: "Baik, saya teruskan.",
        reason: "refund_request",
      };
      await deps.recordHandoff(notice);
      expect(await modeOf(chatId)).toBe("human");
      expect((await outbox.get(key))?.state).toBe("pending");
      await deps.recordHandoff(notice);
      expect(await deps.sender.attempt(key)).toMatchObject({ state: "sent", claimed: true });
      // A crash after acceptance but before DBOS records the step replays the same key.
      await deps.recordHandoff(notice);
      expect(await deps.sender.attempt(key)).toMatchObject({ state: "sent", claimed: false });
      expect(telegram.callsFor(chatId)).toBe(1);
      expect(await modeOf(chatId)).toBe("human");
    });

    it("blocks a delayed handoff notice after an independent staff takeover", async () => {
      const chatId = newChatId();
      const conversationId = conversationIdFor("telegram", chatId);
      const key = OutboxKey(`reply:${randomUUID()}`);
      const notice = {
        channel: "telegram" as const,
        chatId,
        conversationId,
        key,
        body: "Notice",
        reason: "dispute",
      };
      await deps.recordHandoff(notice);
      await createConversationControlsRepo({ sql: db.sql }).setMode({
        conversationId,
        channel: "telegram",
        chatId,
        mode: "human",
        setBy: "staff",
        reason: "manual",
      });
      await deps.recordHandoff(notice);
      expect(await deps.sender.attempt(key)).toMatchObject({
        state: "cancelled",
        reason: "human_control",
      });
      expect(telegram.callsFor(chatId)).toBe(0);
    });

    it("hands off a thrown provider outage without retrying or sending canned text", async () => {
      const chatId = newChatId();
      const warn = vi.spyOn(logger, "warn");
      let calls = 0;
      agentOutcome = () => {
        calls++;
        throw new RetryableError("provider unavailable");
      };
      const event = await receive(chatId, "53", "FAQ");
      const result = await DBOS.retrieveWorkflow(await enqueueTurn(chatId, event)).getResult();
      expect(result).toMatchObject({ status: "handoff", reason: "agent_unavailable" });
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ reason: "agent_unavailable", error: "RetryableError" }),
        "agent step failed, handing off",
      );
      warn.mockRestore();
      expect(calls).toBe(1);
      expect(await modeOf(chatId)).toBe("human");
      expect(telegram.callsFor(chatId)).toBe(0);
      expect((await outbox.get(OutboxKey(`reply:${event.id}`)))?.state).toBe("cancelled");
    });

    it("confines staff alerts to the configured recipient and settles a released claim", async () => {
      const other = newChatId();
      const key = await enqueueReply(other, "telegram", "staff:alert");
      expect(await deps.sender.attempt(key)).toMatchObject({
        state: "cancelled",
        reason: "invalid_staff_recipient",
      });
      const ref = randomUUID();
      telegram.script(STAFF_CHAT, ["refused", "ok"]);
      await deps.notifier.notify({ kind: "handoff", ref, summary: "dispute" });
      expect(await outbox.get(OutboxKey(`staff:handoff:${ref}`))).toMatchObject({
        state: "failed",
        reason: "pre_send_retries_exhausted",
      });
    });

    it("keeps staff alerts behind the outbound kill switch", async () => {
      const chatId = newChatId();
      flagState.outbound = false;
      agentOutcome = () => ({ kind: "handoff", agent: "support", reason: "dispute" });
      const event = await receive(chatId, "60", "komplain");
      await DBOS.retrieveWorkflow(await enqueueTurn(chatId, event)).getResult();
      const [row] = await db.sql<{ state: string; reason: string }[]>`
        select state, reason from app.outbox_messages where key = ${`staff:handoff:${event.id}`}`;
      expect(row).toEqual({ state: "cancelled", reason: "outbound_disabled" });
      const staffCalls = telegram.calls.filter(
        (call) => call.chatId === STAFF_CHAT && call.text.includes(event.id),
      );
      expect(staffCalls).toEqual([]);
    });
  });

  describe("reconciler", () => {
    it("two reconcilers create a single staff review and never trust cross-channel evidence", async () => {
      const key = await enqueueReply(newChatId());
      const id = randomUUID();
      await outbox.claim(key, id);
      await outbox.markUnknown(key, id, "timeout");
      await db.sql`insert into app.status_events(channel, provider_message_id, status, occurred_at, outbox_key)
        values ('whatsapp', ${randomUUID()}, 'read', now(), ${key})`;
      await Promise.all([reconcilerAt(Date.now()).runOnce(), reconcilerAt(Date.now()).runOnce()]);
      expect((await outbox.get(key))?.state).toBe("unknown");
      expect(alerts.filter((alert) => alert.ref === key)).toHaveLength(1);
    });

    it("matches web history by session and key before escalating", async () => {
      const web = createWebChatChannel({ sessionSecret: "x".repeat(32) });
      const chatId = newChatId();
      const key = await enqueueReply(chatId, "web");
      await outbox.claim(key, randomUUID());
      await web.send({ chatId, text: "Demo Academy", outboxKey: key });
      await createReconciler({
        sql: db.sql,
        outbox,
        notifier,
        channels: { web },
        flags,
        clock: { now: () => new Date(Date.now() + 180_000) },
      }).runOnce();
      expect(await outbox.get(key)).toMatchObject({
        state: "sent",
        providerMessageId: web.getHistory(chatId)[0]?.id,
      });
      expect(alerts.some((alert) => alert.ref === key)).toBe(false);
    });

    it("prefers failed over sent and refuses conflicting provider ids", async () => {
      const chatId = newChatId();
      const key = await enqueueReply(chatId, "whatsapp");
      const id = randomUUID();
      await outbox.claim(key, id);
      await outbox.markUnknown(key, id, "timeout");
      const record = createStatusEventsRepo({ sql: db.sql }).record;
      const event = {
        channel: "whatsapp",
        type: "status",
        accountId: "default",
        outboxKey: key,
        occurredAt: new Date(),
        providerMessageId: ProviderMessageId(randomUUID()),
      } as const;
      await record({ ...event, status: "sent" });
      await record({ ...event, status: "failed" });
      await record({
        ...event,
        status: "read",
        providerMessageId: ProviderMessageId(randomUUID()),
      });
      await reconcilerAt(Date.now()).runOnce();
      expect(await outbox.get(key)).toMatchObject({
        state: "failed",
        deliveryStatus: "failed",
        providerMessageId: event.providerMessageId,
      });
    });

    it("moves stale sending rows to unknown and resolves unknown rows from status events", async () => {
      const chatId = newChatId();
      const key = await enqueueReply(chatId, "whatsapp");
      await outbox.claim(key, randomUUID());
      await db.sql`insert into app.status_events (channel, provider_message_id, status, occurred_at, outbox_key)
                   values ('whatsapp', 'wamid.TEST1', 'delivered', now(), ${key})`;
      const report = await reconcilerAt(Date.now() + 3 * 60_000).runOnce();
      expect(report).toMatchObject({ staleToUnknown: expect.any(Number) });
      const row = await outbox.get(key);
      expect(row).toMatchObject({
        state: "sent",
        deliveryStatus: "delivered",
        providerMessageId: "wamid.TEST1",
      });
    });

    it("sends a Telegram unknown to staff at once, and only once", async () => {
      const chatId = newChatId();
      telegram.script(chatId, ["timeout"]);
      const key = await enqueueReply(chatId);
      await runSend(key);
      const reconciler = reconcilerAt(Date.now());
      await reconciler.runOnce();
      await reconciler.runOnce();
      expect(alerts.filter((alert) => alert.ref === key)).toHaveLength(1);
      expect(alerts[0]).toMatchObject({ kind: "unknown_send" });
      expect((await outbox.get(key))?.state).toBe("unknown");
      expect(telegram.callsFor(chatId)).toBe(1);
    });

    it("waits for WhatsApp evidence inside the window before asking staff", async () => {
      const chatId = newChatId();
      whatsapp.script(chatId, ["http_5xx"]);
      const key = await enqueueReply(chatId, "whatsapp");
      await runSend(key);
      await reconcilerAt(Date.now()).runOnce();
      expect(alerts.filter((alert) => alert.ref === key)).toHaveLength(0);
      await reconcilerAt(Date.now() + 31 * 60_000).runOnce();
      expect(alerts.filter((alert) => alert.ref === key)).toHaveLength(1);
    });

    it("does nothing while the deploy drain is on", async () => {
      flagState.draining = true;
      expect(await reconcilerAt(Date.now()).runOnce()).toEqual({ skipped: "draining" });
    });
  });

  describe("pending actions", () => {
    const pendingRepo = () => createPendingActionsRepo({ db: db.db });

    it("recovers after approval commits before the DBOS checkpoint", async () => {
      const chatId = newChatId();
      const key = `retention:${randomUUID()}`;
      const { action } = await pendingRepo().create({
        businessKey: key,
        kind: "retention_approval",
        deadlineAt: new Date(Date.now() + 60_000),
        payload: {
          outbox: {
            key,
            chatId,
            channel: "telegram",
            body: "Demo Academy",
            purpose: "retention:checkin",
          },
        },
      });
      await pendingRepo().transition(action.id, "approve", { resolvedBy: "staff-1" });
      const handle = await DBOS.startWorkflow(workflows.pendingTransition, {
        workflowID: `pending:${action.id}:approve`,
      })({ pendingActionId: action.id, transition: "approve", actor: "staff-1" });
      expect(await handle.getResult()).toMatchObject({
        status: "approved",
        send: { state: "sent" },
      });
      expect(telegram.reachedFor(chatId)).toBe(1);
    });

    it("an approval sends the stored draft once, even if the button is pressed twice", async () => {
      const chatId = newChatId();
      const draftKey = `retention:${randomUUID()}:2026-12`;
      const { action } = await pendingRepo().create({
        businessKey: `approval:${draftKey}`,
        kind: "retention_approval",
        deadlineAt: new Date(Date.now() + 3_600_000),
        payload: {
          outbox: {
            key: draftKey,
            channel: "telegram",
            chatId,
            body: "Halo! Kami rindu kamu di kelas. Mau dijadwalkan ulang?",
            purpose: "retention:checkin",
          },
        },
      });
      const input = {
        pendingActionId: action.id,
        transition: "approve" as const,
        actor: "staff-1",
      };
      const first = await DBOS.startWorkflow(workflows.pendingTransition, {
        workflowID: `pending:${action.id}:approve`,
      })(input);
      expect(await first.getResult()).toMatchObject({
        status: "approved",
        send: { state: "sent" },
      });
      const again = await DBOS.startWorkflow(workflows.pendingTransition, {
        workflowID: `pending:${action.id}:approve:retry`,
      })(input);
      expect(await again.getResult()).toEqual({ status: "ignored", state: "completed" });
      expect(telegram.callsFor(chatId)).toBe(1);
    });

    it("an approval after the service window closed cancels instead of sending late", async () => {
      const chatId = newChatId();
      const draftKey = `retention:${randomUUID()}:2026-12`;
      const { action } = await pendingRepo().create({
        businessKey: `approval:${draftKey}`,
        kind: "retention_approval",
        deadlineAt: new Date(Date.now() + 3_600_000),
        payload: {
          outbox: {
            key: draftKey,
            channel: "whatsapp",
            chatId,
            body: "Halo!",
            purpose: "retention:checkin",
          },
        },
      });
      whatsapp.setWindowOpen(false);
      const handle = await DBOS.startWorkflow(workflows.pendingTransition, {
        workflowID: `pending:${action.id}:approve`,
      })({ pendingActionId: action.id, transition: "approve", actor: "staff-1" });
      expect(await handle.getResult()).toMatchObject({
        status: "approved",
        send: { state: "cancelled", reason: "outside_service_window" },
      });
      expect(whatsapp.callsFor(chatId)).toBe(0);
    });

    it("the deadline sweep expires overdue actions once and alerts staff", async () => {
      const { action } = await pendingRepo().create({
        businessKey: `approval:${randomUUID()}`,
        kind: "retention_approval",
        deadlineAt: new Date(Date.now() - 1000),
      });
      const sweep = await DBOS.startWorkflow(workflows.sweep)(new Date(), null);
      await sweep.getResult();
      await DBOS.retrieveWorkflow(`pending:${action.id}:expire`).getResult();
      expect((await pendingRepo().get(action.id))?.state).toBe("expired");
      expect(alerts).toContainEqual(
        expect.objectContaining({ kind: "pending_expired", ref: action.id }),
      );
      // A second sweep finds nothing to do; an approval after expiry is ignored.
      await (await DBOS.startWorkflow(workflows.sweep)(new Date(), null)).getResult();
      const late = await DBOS.startWorkflow(workflows.pendingTransition)({
        pendingActionId: action.id,
        transition: "approve",
        actor: "staff-1",
      });
      expect(await late.getResult()).toEqual({ status: "ignored", state: "expired" });
    });

    it("the sweep is a no-op while draining", async () => {
      const { action } = await pendingRepo().create({
        businessKey: `approval:${randomUUID()}`,
        kind: "retention_approval",
        deadlineAt: new Date(Date.now() - 1000),
      });
      flagState.draining = true;
      await (await DBOS.startWorkflow(workflows.sweep)(new Date(), null)).getResult();
      expect((await pendingRepo().get(action.id))?.state).toBe("open");
    });
  });

  function senderDeps() {
    return {
      outbox,
      guards: deps.guards,
      channels: { telegram: telegram.channel, whatsapp: whatsapp.channel },
      notifier,
      logger,
    };
  }

  function reconcilerAt(epochMs: number) {
    return createReconciler({
      sql: db.sql,
      outbox,
      notifier,
      channels: { telegram: telegram.channel, whatsapp: whatsapp.channel },
      flags,
      clock: { now: () => new Date(epochMs) },
    });
  }
});
