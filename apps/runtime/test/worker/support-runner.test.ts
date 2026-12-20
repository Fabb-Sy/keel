import type { StudentDirectory } from "@keel/agents";
import {
  type ChannelKind,
  CourseId,
  err,
  GuardianId,
  type KnowledgeHit,
  type KnowledgePort,
  type LlmPort,
  OutboxKey,
  ok,
  RetryableError,
  SessionId,
  StudentId,
} from "@keel/core";
import type { IdentityMatch } from "@keel/db/repos";
import { describe, expect, it } from "vitest";
import {
  bindingFor,
  createOfflineLlm,
  createOutboxStaffNotifier,
  createSupportAgentRunner,
  type StaffNotifier,
  staffAlertText,
  type TurnContext,
  toTurnOutcome,
} from "../../src/roles/worker/index.js";

// Thursday 17 December 2026, 10:00 WIB: inside staff hours.
const clock = { now: () => new Date("2026-12-17T03:00:00Z") };
const STUDENT = StudentId("5d1c4c55-62a3-4bd0-9a43-2f7f0a6c1e01");
const SIBLING = StudentId("5d1c4c55-62a3-4bd0-9a43-2f7f0a6c1e02");

const HIT: KnowledgeHit = {
  documentId: "faq-harga",
  chunkId: "faq-harga#1",
  title: "Harga kursus",
  section: "Harga",
  excerpt: "Kursus Desain Grafis & UI Dasar berbiaya Rp750.000 untuk 8 sesi.",
  score: 0.03,
};

function turn(text: string, overrides: Partial<TurnContext> = {}): TurnContext {
  return {
    workflowKey: "wf-1",
    inboxEventId: "85bbdf61-bfbb-44e5-838a-3dbe5825a184",
    channel: "telegram",
    accountId: "bot",
    chatId: "synth_learner_0007",
    conversationId: "telegram:synth_learner_0007",
    senderId: "synth_learner_0007",
    text,
    receivedAt: clock.now().toISOString(),
    dispatchState: "dispatched",
    history: [],
    ...overrides,
  };
}

function setup(
  options: {
    matches?: IdentityMatch[];
    hits?: KnowledgeHit[];
    answer?: Record<string, unknown> | "fail" | "transient" | "fatal";
    offline?: boolean;
  } = {},
) {
  const calls = {
    llm: [] as ChannelKind[],
    model: 0,
    knowledge: [] as string[],
    schedule: [] as string[],
  };
  const port: LlmPort = {
    async generateObject(input) {
      calls.model += 1;
      if (options.answer === "transient") throw new RetryableError("private request");
      if (options.answer === "fatal") throw new Error("private request");
      if (options.answer === "fail") return err({ kind: "invalid_output", detail: "fake" });
      return ok({
        object: input.parse({
          kind: "answer",
          answerable: true,
          handoffReason: "none",
          language: "id",
          answer: "Biaya kursus Desain Grafis & UI Dasar adalah Rp750.000 untuk 8 sesi.",
          citedChunkIds: [HIT.chunkId],
          ...options.answer,
        }),
        model: "google:fake-model",
        usage: { inputTokens: 10, outputTokens: 5, costMicros: 0 },
      });
    },
    async embed() {
      return err({ kind: "refused", detail: "unused" });
    },
  };
  const knowledge: KnowledgePort = {
    async search(input) {
      calls.knowledge.push(input.audience);
      return ok(options.hits ?? [HIT]);
    },
    async getSection() {
      return err({ kind: "not_found" });
    },
  };
  const students: StudentDirectory = {
    async listUpcomingSessions(input) {
      calls.schedule.push(input.studentId);
      return ok([
        {
          sessionId: SessionId("ses-1"),
          courseId: CourseId("crs-1"),
          courseTitle: "Desain Grafis & UI Dasar",
          sessionNumber: 3,
          startsAt: new Date("2026-12-21T12:00:00Z"),
          endsAt: new Date("2026-12-21T13:30:00Z"),
          platform: "zoom",
        },
      ]);
    },
    async getRetentionRecord() {
      return err({ kind: "not_found" });
    },
  };
  const runner = createSupportAgentRunner({
    identity: { resolve: async () => options.matches ?? [] },
    knowledge,
    llm: options.offline
      ? createOfflineLlm()
      : {
          forChannel: (channel) => {
            calls.llm.push(channel);
            return port;
          },
        },
    students,
    minScore: 0.01,
    clock,
  });
  const run = (t: TurnContext) => runner.run({ turn: t, signal: new AbortController().signal });
  return { run, calls };
}

describe("support agent runner", () => {
  it("answers from public knowledge with channel-bound model access", async () => {
    const { run, calls } = setup();
    const outcome = await run(turn("Berapa harga kursus desain grafis?"));
    expect(outcome).toEqual({
      kind: "reply",
      agent: "support",
      text: expect.stringContaining("Rp750.000"),
    });
    expect(calls.llm).toEqual(["telegram"]);
    expect(calls.model).toBe(1);
    expect(calls.knowledge).toEqual(["public"]);
  });

  it("hands off with the staff-hours notice when evidence is below KB_MIN_SCORE", async () => {
    const { run } = setup({ hits: [{ ...HIT, score: 0.001 }] });
    const outcome = await run(turn("Berapa harga kursus desain grafis?"));
    expect(outcome).toMatchObject({ kind: "handoff", agent: "support", reason: "low_confidence" });
    expect(outcome.kind === "handoff" && outcome.text).toContain("staf Demo Academy");
  });

  it("maps a deterministic handoff with its escalation code, without calling the model", async () => {
    const { run, calls } = setup();
    const outcome = await run(turn("refund"));
    expect(outcome).toMatchObject({
      kind: "handoff",
      reason: "refund_request",
      escalation: "ESC-REFUND",
    });
    expect(calls.model).toBe(0);
    expect(calls.knowledge).toEqual([]);
  });

  it("hands off when the model call fails", async () => {
    const { run } = setup({ answer: "fail" });
    expect(await run(turn("Berapa harga kursus desain grafis?"))).toMatchObject({
      kind: "handoff",
      reason: "llm_error",
    });
  });

  it.each([{ audience: "staff" }, { status: "draft" }])(
    "rejects leaked nonpublic evidence %o before prompting",
    async (metadata) => {
      const { run, calls } = setup({ hits: [{ ...HIT, ...metadata }] });
      expect(await run(turn("Berapa harga kursus desain grafis?"))).toMatchObject({
        kind: "handoff",
        reason: "low_confidence",
      });
      expect(calls.model).toBe(0);
    },
  );

  it("keeps provider errors out of workflow errors and never substitutes a canned answer", async () => {
    const question = turn("Berapa harga kursus desain grafis?");
    const transient = setup({ answer: "transient" });
    await expect(transient.run(question)).rejects.toMatchObject({
      name: "RetryableError",
      message: "support unavailable",
    });
    expect(transient.calls.model).toBe(1);
    await expect(setup({ answer: "fatal" }).run(question)).rejects.toThrow(
      /^support agent failed$/,
    );
  });

  it("does not call the directory for ambiguous, shared or anonymous chats", async () => {
    const guardian = { kind: "guardian", guardianId: GuardianId("g"), studentId: STUDENT } as const;
    const ambiguous = setup({ matches: [guardian, { ...guardian, studentId: SIBLING }] });
    await ambiguous.run(turn("jadwal saya"));
    expect(ambiguous.calls.schedule).toEqual([]);
    const shared = setup({ matches: [guardian] });
    for (const overrides of [
      { channel: "web" as const },
      { senderId: "different" },
      { chatId: "-1", senderId: "-1" },
    ]) {
      await shared.run(turn("jadwal saya", overrides));
    }
    expect(shared.calls.schedule).toEqual([]);
  });

  it("shows only the bound student's schedule, and nothing for an unbound chat", async () => {
    const bound = setup({ matches: [{ kind: "student", studentId: STUDENT }] });
    const outcome = await bound.run(turn("jadwal saya"));
    expect(outcome).toMatchObject({ kind: "reply" });
    expect(outcome.kind === "reply" && outcome.text).toContain("Desain Grafis & UI Dasar");
    expect(bound.calls.schedule).toEqual([STUDENT]);

    const web = setup();
    const unbound = await web.run(turn("jadwal saya", { channel: "web", chatId: "s-1" }));
    expect(unbound.kind === "reply" && unbound.text).toContain("hubungkan akun");
    expect(web.calls.schedule).toEqual([]);
  });

  it("refuses other people's data as a fixed reply", async () => {
    const { run, calls } = setup({ matches: [{ kind: "student", studentId: STUDENT }] });
    const outcome = await run(turn("jadwal teman saya Budi kapan?"));
    expect(outcome.kind).toBe("reply");
    expect(calls.schedule).toEqual([]);
  });

  it("stops before the agent runs when the step deadline already passed", async () => {
    const { calls } = setup();
    const controller = new AbortController();
    controller.abort();
    const runner = createSupportAgentRunner({
      identity: { resolve: async () => [] },
      knowledge: { search: async () => ok([]), getSection: async () => err({ kind: "not_found" }) },
      llm: { forChannel: () => ({}) as LlmPort },
      students: {} as StudentDirectory,
      minScore: 0,
      clock,
    });
    await expect(runner.run({ turn: turn("halo"), signal: controller.signal })).rejects.toThrow();
    expect(calls.llm).toEqual([]);
  });
});

describe("support agent runner without an LLM provider", () => {
  it("keeps deterministic routes: greeting reply and refund handoff", async () => {
    const { run } = setup({ offline: true });
    expect(await run(turn("Halo"))).toMatchObject({ kind: "reply", agent: "support" });
    expect(await run(turn("refund"))).toMatchObject({
      kind: "handoff",
      reason: "refund_request",
      escalation: "ESC-REFUND",
    });
  });

  it("answers a question that needs the model with the canned reply, not a handoff", async () => {
    const { run, calls } = setup({ offline: true });
    const outcome = await run(turn("Berapa harga kursus desain grafis?"));
    expect(outcome).toEqual({
      kind: "reply",
      agent: "support",
      text: expect.stringContaining("Tim Demo Academy"),
    });
    expect(outcome.kind === "reply" && outcome.text).not.toContain("Rp");
    expect(calls.knowledge).toEqual(["public"]);
  });
});

describe("bindingFor", () => {
  it("binds exactly one student, as student or guardian", () => {
    expect(bindingFor([])).toBeNull();
    expect(bindingFor([{ kind: "student", studentId: STUDENT }])).toEqual({
      studentId: STUDENT,
      role: "student",
    });
    expect(
      bindingFor([{ kind: "guardian", guardianId: GuardianId("g-1"), studentId: STUDENT }]),
    ).toEqual({ studentId: STUDENT, role: "guardian" });
  });

  it("treats a guardian of several students, or mixed roles, as unbound", () => {
    expect(
      bindingFor([
        { kind: "guardian", guardianId: GuardianId("g-1"), studentId: STUDENT },
        { kind: "guardian", guardianId: GuardianId("g-1"), studentId: SIBLING },
      ]),
    ).toBeNull();
    expect(
      bindingFor([
        { kind: "student", studentId: STUDENT },
        { kind: "guardian", guardianId: GuardianId("g-1"), studentId: STUDENT },
      ]),
    ).toBeNull();
  });
});

describe("toTurnOutcome", () => {
  const base = { promptVersion: "v", reason: "x" } as const;
  it("maps none, propose and empty replies to no send", () => {
    expect(toTurnOutcome({ ...base, action: "none", reason: "empty_message" })).toEqual({
      kind: "none",
      agent: "support",
      reason: "empty_message",
    });
    expect(toTurnOutcome({ ...base, action: "reply", reason: "answered", text: " " })).toEqual({
      kind: "none",
      agent: "support",
      reason: "answered:empty",
    });
  });
});

describe("outbox staff notifier", () => {
  function notifierWith(state: "sent" | "cancelled" | "throw") {
    const logged: string[] = [];
    const warnings: string[] = [];
    const enqueued: { key: string; chatId: string; body: string; purpose?: string }[] = [];
    const fallback: StaffNotifier = {
      notify: async (input) => {
        logged.push(`${input.kind}:${input.ref}`);
      },
    };
    const notifier = createOutboxStaffNotifier({
      chatId: "-1001234567890",
      outbox: {
        failPending: async () => true,
        enqueue: async (input) => {
          enqueued.push(input);
          return "created";
        },
      },
      attempt: async (key) => {
        if (state === "throw") throw new Error("claim released");
        return { key, state, claimed: true, ...(state === "cancelled" ? { reason: "x" } : {}) };
      },
      fallback,
      logger: { warn: (_obj, msg) => warnings.push(msg) },
    });
    return { notifier, logged, warnings, enqueued };
  }

  it("logs, then enqueues one idempotent alert for the staff chat without customer text", async () => {
    const { notifier, logged, enqueued, warnings } = notifierWith("sent");
    const alert = {
      kind: "handoff",
      ref: "85bbdf61-bfbb-44e5-838a-3dbe5825a184",
      summary: "handoff requested (dispute)",
    } as const;
    await notifier.notify(alert);
    expect(logged).toEqual(["handoff:85bbdf61-bfbb-44e5-838a-3dbe5825a184"]);
    expect(enqueued).toEqual([
      {
        key: OutboxKey("staff:handoff:85bbdf61-bfbb-44e5-838a-3dbe5825a184"),
        channel: "telegram",
        chatId: "-1001234567890",
        body: staffAlertText(alert),
        purpose: "staff:alert",
        conversationId: null,
      },
    ]);
    expect(staffAlertText(alert)).toBe(
      "[Keel] Handoff: a customer needs a staff reply\nRef: 85bbdf61-bfbb-44e5-838a-3dbe5825a184\nhandoff requested (dispute)",
    );
    expect(warnings).toEqual([]);
  });

  it("does not forward free text or channel identifiers", async () => {
    const { notifier, enqueued } = notifierWith("sent");
    await notifier.notify({
      kind: "handoff",
      ref: "whatsapp:6200001100001:1",
      summary: "handoff requested (Demo Student 0001)",
    });
    expect(enqueued).toHaveLength(1);
    expect(JSON.stringify(enqueued)).not.toMatch(/6200001100001|Demo Student/);
  });

  it("never throws when delivery fails, and keeps alerts about alerts in the log", async () => {
    const failing = notifierWith("throw");
    await failing.notifier.notify({ kind: "send_failed", ref: "reply:1", summary: "s" });
    expect(failing.warnings).toEqual(["staff alert delivery failed"]);

    const cancelled = notifierWith("cancelled");
    await cancelled.notifier.notify({ kind: "send_failed", ref: "reply:2", summary: "s" });
    expect(cancelled.warnings).toEqual(["staff alert not delivered to the staff chat"]);

    const loop = notifierWith("sent");
    await loop.notifier.notify({ kind: "unknown_send", ref: "staff:handoff:1", summary: "s" });
    expect(loop.logged).toEqual(["unknown_send:staff:handoff:1"]);
    expect(loop.enqueued).toEqual([]);
  });
});
