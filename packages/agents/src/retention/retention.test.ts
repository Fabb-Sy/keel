import { SessionId, StudentId } from "@keel/core";
import { describe, expect, it } from "vitest";
import { createFakeLlm, createFakeStudents, fixedClock, promptText } from "../../test/fakes.js";
import { OPT_OUT_FOOTER } from "../shared/outbound.js";
import type { AttendanceStatus, ContactRecord, RetentionRecord } from "../student-directory.js";
import { retention } from "./index.js";
import { assignHoldout, evaluateRetentionEligibility } from "./policy.js";
import { RETENTION_PROMPT_VERSION } from "./prompt.js";
import { retentionContextSchema } from "./schema.js";

// Friday 18 December 2026, 06:00 WIB (the daily scan).
const NOW = new Date("2026-12-17T23:00:00Z");
const DAY = 86_400_000;
const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY);

function sessions(...statuses: [number, AttendanceStatus][]) {
  return statuses.map(([days, attendance], index) => ({
    sessionId: SessionId(`ses-${index + 1}`),
    scheduledAt: daysAgo(days),
    attendance,
  }));
}

const ADULT_CONTACT: ContactRecord = {
  kind: "student",
  firstName: "Dimas",
  verified: true,
  isAdult: true,
  retentionConsent: true,
  suppressed: false,
};

function record(overrides: Partial<RetentionRecord> = {}): RetentionRecord {
  return {
    studentId: StudentId("stu-0101"),
    firstName: "Dimas",
    isMinor: false,
    courseTitle: "Spreadsheet & Analisis Data",
    timezone: "Asia/Jakarta",
    language: "id",
    contact: ADULT_CONTACT,
    sessions: sessions([10, "attended"], [7, "missed"], [3, "missed"], [-1, "upcoming"]),
    pauses: [],
    lastRetentionOutreachAt: null,
    holdout: false,
    conversationMode: "ai",
    ...overrides,
  };
}

describe("retention eligibility rule", () => {
  it("is eligible after the two most recent scheduled sessions were missed", () => {
    expect(evaluateRetentionEligibility(record(), NOW)).toEqual({
      status: "eligible",
      missedSessionIds: ["ses-3", "ses-2"],
    });
  });

  it("is not eligible when the student attended after a miss", () => {
    const r = record({ sessions: sessions([10, "missed"], [7, "missed"], [3, "attended"]) });
    expect(evaluateRetentionEligibility(r, NOW)).toEqual({
      status: "ineligible",
      reason: "not_enough_missed",
    });
  });

  it("skips rescheduled and cancelled sessions", () => {
    const r = record({
      sessions: sessions([10, "missed"], [7, "rescheduled"], [5, "cancelled"], [3, "missed"]),
    });
    expect(evaluateRetentionEligibility(r, NOW).status).toBe("eligible");
  });

  it("does not count misses inside an approved pause", () => {
    const r = record({
      sessions: sessions([20, "attended"], [7, "missed"], [3, "missed"]),
      pauses: [{ startsAt: daysAgo(8), endsAt: daysAgo(4), status: "approved" }],
    });
    expect(evaluateRetentionEligibility(r, NOW)).toMatchObject({ reason: "not_enough_missed" });
  });

  it("counts misses inside a pause that was not approved", () => {
    const r = record({
      pauses: [{ startsAt: daysAgo(8), endsAt: daysAgo(1), status: "pending" }],
    });
    expect(evaluateRetentionEligibility(r, NOW).status).toBe("eligible");
  });

  it("is not eligible during an active approved pause", () => {
    const r = record({
      pauses: [
        { startsAt: daysAgo(1), endsAt: new Date(NOW.getTime() + 7 * DAY), status: "approved" },
      ],
    });
    expect(evaluateRetentionEligibility(r, NOW)).toMatchObject({ reason: "approved_pause" });
  });

  it("ignores future sessions", () => {
    const r = record({ sessions: sessions([3, "missed"], [-2, "missed"], [-5, "upcoming"]) });
    expect(evaluateRetentionEligibility(r, NOW)).toMatchObject({ reason: "not_enough_missed" });
  });

  const contact = ADULT_CONTACT;
  it.each([
    [{ contact: null }, "no_contact"],
    [{ contact: { ...contact, verified: false } }, "unverified_contact"],
    [{ contact: { ...contact, isAdult: false } }, "minor_contact"],
    [{ isMinor: true }, "minor_contact"],
    [{ contact: { ...contact, retentionConsent: false } }, "no_consent"],
    [{ contact: { ...contact, suppressed: true } }, "suppressed"],
    [{ conversationMode: "human" as const }, "human_takeover"],
    [{ lastRetentionOutreachAt: daysAgo(13) }, "frequency_cap"],
  ])("rejects %o", (overrides, reason) => {
    expect(evaluateRetentionEligibility(record(overrides), NOW)).toEqual({
      status: "ineligible",
      reason,
    });
  });

  it("allows a minor's verified, consenting guardian", () => {
    const r = record({
      isMinor: true,
      contact: { ...contact, kind: "guardian", firstName: "Ibu Rina" },
    });
    expect(evaluateRetentionEligibility(r, NOW).status).toBe("eligible");
  });

  it("allows a new check-in once 14 days have passed", () => {
    const r = record({ lastRetentionOutreachAt: daysAgo(14) });
    expect(evaluateRetentionEligibility(r, NOW).status).toBe("eligible");
  });

  it("does not count duplicate attendance rows as two misses", () => {
    const [miss] = sessions([2, "missed"]);
    if (!miss) throw new Error("missing fixture");
    expect(evaluateRetentionEligibility(record({ sessions: [miss, miss] }), NOW)).toMatchObject({
      reason: "not_enough_missed",
    });
  });
  it("does not allow the configured policy to relax the minimum or cap", () => {
    const policy = { minMissedSessions: 1, frequencyCapDays: 1 };
    expect(
      evaluateRetentionEligibility(record({ sessions: sessions([2, "missed"]) }), NOW, policy),
    ).toMatchObject({ reason: "not_enough_missed" });
    expect(
      evaluateRetentionEligibility(
        record({ lastRetentionOutreachAt: new Date(daysAgo(14).getTime() + 1) }),
        NOW,
        policy,
      ),
    ).toMatchObject({ reason: "frequency_cap" });
  });

  it("reports holdout students as holdout only after every other rule passes", () => {
    expect(evaluateRetentionEligibility(record({ holdout: true }), NOW).status).toBe("holdout");
    expect(
      evaluateRetentionEligibility(record({ holdout: true, conversationMode: "human" }), NOW),
    ).toMatchObject({ status: "ineligible", reason: "human_takeover" });
  });
});

describe("holdout assignment", () => {
  it("is deterministic and close to the configured share", () => {
    const ids = Array.from({ length: 2_000 }, (_, index) => `stu-${index}`);
    const first = ids.map((studentId) => assignHoldout({ studentId, seed: 20261217, pct: 0.2 }));
    const second = ids.map((studentId) => assignHoldout({ studentId, seed: 20261217, pct: 0.2 }));
    expect(second).toEqual(first);
    const share = first.filter(Boolean).length / ids.length;
    expect(share).toBeGreaterThan(0.17);
    expect(share).toBeLessThan(0.23);
    expect(assignHoldout({ studentId: "stu-1", seed: 1, pct: 0 })).toBe(false);
    expect(assignHoldout({ studentId: "stu-1", seed: 1, pct: 1 })).toBe(true);
  });
});

describe("retention agent", () => {
  const guardianRecord = record({
    isMinor: true,
    language: "id",
    contact: {
      kind: "guardian",
      firstName: "Rina",
      verified: true,
      isAdult: true,
      retentionConsent: true,
      suppressed: false,
    },
  });

  function ports(r: RetentionRecord | undefined, respond?: Parameters<typeof createFakeLlm>[0]) {
    return {
      llm: createFakeLlm(
        respond ??
          (() => {
            throw new Error("the model must not be called");
          }),
      ),
      students: createFakeStudents({ records: r === undefined ? {} : { [r.studentId]: r } }),
      clock: fixedClock(NOW.toISOString()),
    };
  }

  const ctx = retentionContextSchema.parse({ studentId: "stu-0101" });

  it("proposes a check-in for staff approval, never a direct send", async () => {
    const p = ports(guardianRecord, () => ({
      message:
        "kami belum melihat {nama_siswa} di dua sesi terakhir. Jika ada kendala, kami siap membantu dengan rekaman atau jadwal pengganti.",
    }));
    const decision = await retention.run(ctx, p);
    expect(decision).toMatchObject({
      action: "propose",
      reason: "draft_ready",
      promptVersion: RETENTION_PROMPT_VERSION,
      eligibility: { status: "eligible", missedSessionIds: ["ses-3", "ses-2"] },
    });
    expect(decision.text?.startsWith("Halo Rina, kami belum melihat Dimas")).toBe(true);
    expect(decision.text?.endsWith(OPT_OUT_FOOTER.id)).toBe(true);
    expect(p.students.lookups).toEqual(["stu-0101"]);
    const prompt = promptText(p.llm.calls[0]);
    expect(prompt).not.toContain("Dimas");
    expect(prompt).not.toContain("Rina");
    expect(prompt).toContain("orang tua/wali");
  });

  it.each([null, ADULT_CONTACT, { ...ADULT_CONTACT, kind: "guardian" as const, verified: false }])(
    "does not draft for a minor without a verified guardian (#%#)",
    async (contact) => {
      const p = ports(record({ isMinor: true, contact }));
      const decision = await retention.run(ctx, p);
      expect(decision.action).toBe("none");
      expect(decision.text).toBeUndefined();
      expect(p.llm.calls).toHaveLength(0);
    },
  );

  it("sends only recipient type, count and language even if a course label includes personal information", async () => {
    const p = ports({ ...guardianRecord, courseTitle: "Dimas Rina +99912345678" }, () => ({
      message: "Apa kabar {nama_siswa}?",
    }));
    expect(await retention.run(ctx, p)).toMatchObject({ action: "propose", reason: "draft_ready" });
    expect(p.llm.calls).toHaveLength(1);
    expect(promptText(p.llm.calls[0])).not.toMatch(/Dimas|Rina|99912345678|stu-0101/);
  });
  it("rejects a different student's SIS record", async () => {
    const p = ports(guardianRecord);
    p.students.getRetentionRecord = async () => ({
      ok: true,
      value: record({ studentId: StudentId("stu-9999") }),
    });
    expect(await retention.run(ctx, p)).toMatchObject({
      action: "none",
      reason: "sis_unavailable",
    });
    expect(p.llm.calls).toHaveLength(0);
  });
  it("rejects a model-supplied action and keeps the fallback behind approval", async () => {
    const p = ports(guardianRecord, () => ({ message: "Hello", action: "reply" }));
    expect(await retention.run(ctx, p)).toMatchObject({
      action: "propose",
      reason: "template_fallback",
    });
  });

  it("does nothing for holdout students and makes no model call", async () => {
    const p = ports(record({ holdout: true }));
    const decision = await retention.run(ctx, p);
    expect(decision).toMatchObject({ action: "none", reason: "holdout" });
    expect(p.llm.calls).toHaveLength(0);
  });

  it("does nothing for ineligible students", async () => {
    const p = ports(record({ lastRetentionOutreachAt: daysAgo(3) }));
    const decision = await retention.run(ctx, p);
    expect(decision).toMatchObject({ action: "none", reason: "frequency_cap" });
    expect(p.llm.calls).toHaveLength(0);
  });

  it.each([
    ["a price", "kelas lanjutan hanya Rp500.000 untuk {nama_siswa}."],
    ["an unknown placeholder", "kami rindu {nama_orang_tua} dan {nama_siswa}."],
    ["an inherited placeholder", "hai {constructor}"],
    ["a bare amount", "Biaya 750.000."],
    ["markup", "<b>kami</b> menunggu {nama_siswa}."],
  ])("falls back to the template when the draft contains %s", async (_, message) => {
    const decision = await retention.run(
      ctx,
      ports(guardianRecord, () => ({ message })),
    );
    expect(decision).toMatchObject({ action: "propose", reason: "template_fallback" });
    expect(decision.text).toContain("Dimas");
    expect(decision.text).not.toMatch(/[{}<>]|Rp/);
  });

  it("falls back to the template when the model fails", async () => {
    const decision = await retention.run(
      ctx,
      ports(record({ language: "en" }), () => ({ error: { kind: "budget_exhausted" } })),
    );
    expect(decision).toMatchObject({ action: "propose", reason: "template_fallback" });
    expect(decision.text?.startsWith("Hi Dimas, we noticed you have missed")).toBe(true);
    expect(decision.llm).toBeUndefined();
  });

  it("reports a missing student", async () => {
    const decision = await retention.run(ctx, ports(undefined));
    expect(decision).toMatchObject({ action: "none", reason: "student_not_found" });
    expect(decision.eligibility).toBeUndefined();
  });
});
