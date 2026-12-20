import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { assignHoldout, evaluateRetentionEligibility } from "@keel/agents";
import { parsePhoneNumber, SessionId, StudentId } from "@keel/core";
import { SMALL_COHORT_SEED } from "@keel/testing/fixtures";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  addDays,
  ageOn,
  allocate,
  createRng,
  experimentArm,
  type GeneratedCohort,
  generateCohort,
  isSyntheticPhone,
  loadSeedInput,
  missedStreak,
  parseSeedInput,
  type SeedInput,
  SeedInputError,
  seedUuid,
  syntheticPhone,
} from "../src/commands/index.js";
import { classDays, wibInstant } from "../src/commands/seed/calendar.js";

const DEMO_SEED_DIR = fileURLToPath(
  new URL("../../../examples/demo-academy/seed", import.meta.url),
);

const digest = (cohort: GeneratedCohort) =>
  createHash("sha256").update(JSON.stringify(cohort)).digest("hex");

describe("prng helpers", () => {
  it("repeats the same sequence for the same seed", () => {
    const a = createRng("x");
    const b = createRng("x");
    const c = createRng("y");
    const seqA = Array.from({ length: 5 }, () => a.next());
    expect(Array.from({ length: 5 }, () => b.next())).toEqual(seqA);
    expect(Array.from({ length: 5 }, () => c.next())).not.toEqual(seqA);
  });

  it("allocates exact integer shares that sum to the total", () => {
    expect(allocate(300, { a: 0.58, b: 0.22, c: 0.14, d: 0.06 })).toEqual({
      a: 174,
      b: 66,
      c: 42,
      d: 18,
    });
    expect(Object.values(allocate(7, { a: 1, b: 1, c: 1 })).reduce((x, y) => x + y, 0)).toBe(7);
  });

  it("derives stable RFC 9562 version 5 style UUIDs", () => {
    const id = seedUuid("student:demo-stu-0001");
    expect(id).toBe(seedUuid("student:demo-stu-0001"));
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("counts misses at the tail, skipping excused sessions", () => {
    expect(missedStreak(["present", "absent", "absent"])).toBe(2);
    expect(missedStreak(["absent", "absent", "excused"])).toBe(2);
    expect(missedStreak(["absent", "present", "absent"])).toBe(1);
    expect(missedStreak([])).toBe(0);
  });
});

describe("synthetic contacts", () => {
  it("uses the non-dialable +620000 range with E.164 syntax", () => {
    const phone = syntheticPhone("student", 42);
    expect(phone).toBe("+62000011" + "00042");
    expect(parsePhoneNumber(phone)).toBe(phone);
    expect(isSyntheticPhone(phone)).toBe(true);
    expect(isSyntheticPhone("+6281234567890")).toBe(false);
    expect(() => syntheticPhone("guardian", 100_000)).toThrow();
  });
});

describe("generateCohort on the small fixture", () => {
  const input = parseSeedInput(SMALL_COHORT_SEED);

  it("is deterministic", () => {
    expect(digest(generateCohort(input))).toBe(digest(generateCohort(input)));
  });

  it("rejects deliverable or malformed contact overrides", () => {
    for (const override of [
      { telegram_username_prefix: "@demo" },
      { telegram_username_prefix: "1234" },
      { email_domain: "mail.invalid" },
      { email_domain: "host,recipient@demo.example" },
      { phone_prefix: "+628" },
    ]) {
      const raw = structuredClone(SMALL_COHORT_SEED);
      Object.assign(raw.config.cohort.synthetic_contact_rules, override);
      expect(() => parseSeedInput(raw)).toThrow();
    }
  });

  it("uses Jakarta calendar dates across leap days, year boundaries and DST changes elsewhere", () => {
    expect(addDays("2028-03-01", -1)).toBe("2028-02-29");
    expect(classDays("2027-01-01", ["thursday", "friday"], 1, 1)).toEqual([
      "2026-12-31",
      "2027-01-01",
    ]);
    for (const day of ["2028-03-01", "2027-03-14", "2027-11-07", "2027-01-01"]) {
      expect(wibInstant(day, "00:00").toISOString()).toBe(`${addDays(day, -1)}T17:00:00.000Z`);
    }
    expect(() => generateCohort(input, { referenceDate: "2027-02-29" })).toThrow();
  });

  it("changes when the seed changes", () => {
    const other: SeedInput = { ...input, config: { ...input.config, seed: 7 } };
    expect(digest(generateCohort(other))).not.toBe(digest(generateCohort(input)));
  });

  it("rejects a cohort that does not fit the batch capacity", () => {
    const crowded: SeedInput = {
      ...input,
      config: { ...input.config, cohort: { ...input.config.cohort, total_students: 500 } },
    };
    expect(() => generateCohort(crowded)).toThrow(SeedInputError);
  });

  it("rejects config that references an unknown course", () => {
    expect(() =>
      parseSeedInput({
        ...SMALL_COHORT_SEED,
        config: {
          ...SMALL_COHORT_SEED.config,
          cohort: {
            ...SMALL_COHORT_SEED.config.cohort,
            course_enrollment_weights: { "crs-xyz-101": 1 },
          },
        },
      }),
    ).toThrow(SeedInputError);
  });
});

describe("generateCohort on the Demo Academy seed", { timeout: 30_000 }, () => {
  let input: SeedInput;
  let cohort: GeneratedCohort;

  beforeAll(async () => {
    input = await loadSeedInput(DEMO_SEED_DIR);
    cohort = generateCohort(input);
  });

  it("has stable primary keys across runs", () => {
    const again = generateCohort(input);
    expect(again.rows.students.map((s) => s.id)).toEqual(cohort.rows.students.map((s) => s.id));
    expect(digest(again)).toBe(digest(cohort));
  });

  it("produces byte-identical rows independent of wall clock and ambient randomness", async () => {
    const reloaded = await loadSeedInput(DEMO_SEED_DIR);
    vi.useFakeTimers();
    const random = vi.spyOn(Math, "random").mockImplementation(() => {
      throw new Error("unexpected randomness");
    });
    try {
      vi.setSystemTime(new Date("2024-02-29T00:00Z"));
      const before = JSON.stringify(generateCohort(input, { referenceDate: "2027-01-01" }).rows);
      vi.setSystemTime(new Date("2030-04-01T00:00Z"));
      const after = JSON.stringify(generateCohort(reloaded, { referenceDate: "2027-01-01" }).rows);
      expect(after).toBe(before);
    } finally {
      random.mockRestore();
      vi.useRealTimers();
    }
  });

  it("matches the documented default population", () => {
    expect(cohort.summary).toEqual({
      students: 300,
      minors: 54,
      guardians: 54,
      pausedStudents: 12,
      rescheduledStudents: 24,
      twoPlusMissed: 42,
      optedOut: 19,
      holdout: 56,
      retentionEligible: 32,
      eligibleTreatment: 24,
      eligibleHoldout: 8,
      weeklyCandidates: 20,
    });
    expect(
      Object.fromEntries(Object.entries(cohort.rows).map(([key, rows]) => [key, rows.length])),
    ).toEqual({
      courses: 5,
      sessions: 246,
      students: 300,
      guardians: 54,
      bookings: 2592,
      attendance: 1582,
      consents: 755,
      // 19 student opt-outs plus 4 opted-out sales leads.
      leads: 60,
      suppressions: 23,
    });
  });

  it("produces unique ids in every table", () => {
    for (const [table, rows] of Object.entries(cohort.rows)) {
      const ids = (rows as Array<{ id: string }>).map((row) => row.id);
      expect(new Set(ids).size, table).toBe(ids.length);
    }
  });

  it("gives every minor exactly one guardian and no adult a guardian", () => {
    const { students, guardians } = cohort.rows;
    const byStudent = new Map<string, number>();
    for (const guardian of guardians)
      byStudent.set(guardian.studentId, (byStudent.get(guardian.studentId) ?? 0) + 1);
    for (const student of students) {
      expect(byStudent.get(student.id) ?? 0, student.externalRef).toBe(student.isAdult ? 0 : 1);
    }
  });

  it("keeps ages consistent with birth dates, age ranges and course limits", () => {
    const courseById = new Map(input.courses.map((course) => [course.id, course]));
    for (const profile of cohort.profiles) {
      const student = cohort.rows.students.find((s) => s.id === profile.studentId);
      const course = courseById.get(profile.courseId);
      if (!student || !course) throw new Error("missing student or course");
      expect(ageOn(student.birthDate as string, cohort.referenceDate)).toBe(profile.age);
      expect(student.isAdult).toBe(profile.age >= 18);
      expect(profile.age).toBeGreaterThanOrEqual(course.min_age);
      if (course.max_age !== null) expect(profile.age).toBeLessThanOrEqual(course.max_age);
      if (profile.isMinor) {
        expect(profile.age).toBeGreaterThanOrEqual(input.config.demographics.minor_age_range.min);
        // Minors are reached through the guardian only.
        expect(student.phoneE164).toBeNull();
        expect(student.telegramChatId).toBeNull();
      }
    }
  });

  it("hits configured shares within tolerance", () => {
    const { summary } = cohort;
    const total = input.config.cohort.total_students;
    const share = (n: number) => n / total;
    expect(summary.students).toBe(total);
    expect(share(summary.minors)).toBeCloseTo(input.config.demographics.minor_share, 2);
    expect(share(summary.twoPlusMissed)).toBeCloseTo(
      input.config.attendance.patterns.two_plus_missed_sessions.share,
      2,
    );
    expect(share(summary.pausedStudents)).toBeCloseTo(
      input.config.attendance.approved_pause_ratio,
      2,
    );
    expect(share(summary.rescheduledStudents)).toBeCloseTo(
      input.config.attendance.rescheduled_session_ratio,
      2,
    );
    expect(
      Math.abs(share(summary.holdout) - input.config.retention_experiment.holdout_ratio),
    ).toBeLessThan(0.06);
    expect(
      Math.abs(share(summary.optedOut) - input.config.consents.opted_out_suppression_ratio),
    ).toBeLessThan(0.04);
    // Every two-plus student came from the two-plus pattern, and vice versa.
    for (const p of cohort.profiles) {
      expect(p.recentMissedStreak >= 2).toBe(p.pattern === "two_plus_missed_sessions");
    }
    const verifiedGuardians = cohort.rows.guardians.filter((g) => g.verifiedAt).length;
    expect(Math.abs(verifiedGuardians / cohort.rows.guardians.length - 0.92)).toBeLessThan(0.1);
  });

  it("fills batches within capacity and only books sessions of the student's course", () => {
    const sessionById = new Map(cohort.rows.sessions.map((s) => [s.id, s]));
    const perSession = new Map<string, number>();
    for (const booking of cohort.rows.bookings) {
      if (booking.status === "rescheduled" || booking.status === "cancelled") continue;
      perSession.set(booking.sessionId, (perSession.get(booking.sessionId) ?? 0) + 1);
    }
    for (const [sessionId, count] of perSession) {
      expect(count).toBeLessThanOrEqual(sessionById.get(sessionId)?.capacity ?? 0);
    }
    const courseRowId = new Map(
      input.courses.map((c) => [c.id, cohort.rows.courses.find((r) => r.code === c.code)?.id]),
    );
    for (const booking of cohort.rows.bookings) {
      const profile = cohort.profiles.find((p) => p.studentId === booking.studentId);
      expect(sessionById.get(booking.sessionId)?.courseId).toBe(
        courseRowId.get(profile?.courseId ?? ""),
      );
    }
  });

  it("records attendance only for held, booked sessions before the reference date", () => {
    const reference = Date.parse(`${cohort.referenceDate}T00:00:00+07:00`);
    const sessionById = new Map(cohort.rows.sessions.map((s) => [s.id, s]));
    const booked = new Set(cohort.rows.bookings.map((b) => `${b.studentId}:${b.sessionId}`));
    for (const row of cohort.rows.attendance) {
      const session = sessionById.get(row.sessionId);
      expect(session?.status).toBe("held");
      expect(session?.startsAt.getTime()).toBeLessThan(reference);
      expect(booked.has(`${row.studentId}:${row.sessionId}`)).toBe(true);
    }
    for (const session of cohort.rows.sessions) {
      expect(session.status === "held").toBe(session.startsAt.getTime() < reference);
    }
  });

  it("keeps rescheduled and paused sessions excused, not missed", () => {
    for (const booking of cohort.rows.bookings.filter((b) => b.status === "rescheduled")) {
      const mark = cohort.rows.attendance.find(
        (a) => a.studentId === booking.studentId && a.sessionId === booking.sessionId,
      );
      expect(mark?.status).toBe("excused");
    }
    for (const student of cohort.rows.students.filter((s) => s.status === "paused")) {
      expect(student.pausedUntil && student.pausedUntil > cohort.referenceDate).toBe(true);
    }
  });

  it("uses only synthetic contacts", () => {
    for (const session of cohort.rows.sessions)
      expect(session.tutorName).toMatch(/^Demo Tutor \d+$/);
    const domain = input.config.cohort.synthetic_contact_rules.email_domain;
    for (const person of [...cohort.rows.students, ...cohort.rows.guardians]) {
      expect(person.fullName).toMatch(/^Demo (Student|Guardian) \d{4}$/);
      if (person.phoneE164) expect(isSyntheticPhone(person.phoneE164)).toBe(true);
      if (person.email) expect(person.email.endsWith(`@${domain}`)).toBe(true);
      if (person.telegramChatId) expect(person.telegramChatId).toMatch(/^synth_learner_g?\d{4}$/);
    }
  });

  it("gives consents to adults or to guardians of minors, never to minors directly", () => {
    const minorIds = new Set(cohort.rows.students.filter((s) => !s.isAdult).map((s) => s.id));
    const guardianIds = new Set(cohort.rows.guardians.map((g) => g.id));
    for (const consent of cohort.rows.consents) {
      if (consent.subjectType === "student") expect(minorIds.has(consent.subjectId)).toBe(false);
      else expect(guardianIds.has(consent.subjectId)).toBe(true);
    }
    const suppressed = cohort.profiles.filter((p) => p.optedOut);
    const leadChats = new Set(cohort.rows.leads.map((lead) => `${lead.channel}:${lead.chatId}`));
    const studentSuppressions = cohort.rows.suppressions.filter(
      (row) => !leadChats.has(`${row.channel}:${row.chatId}`),
    );
    expect(studentSuppressions).toHaveLength(suppressed.length);
  });

  it("stores adult contact verification on the student row, never for minors", () => {
    const byId = new Map(cohort.rows.students.map((s) => [s.id, s]));
    for (const p of cohort.profiles) {
      const student = byId.get(p.studentId);
      if (!student) throw new Error("student missing");
      if (p.isMinor) expect(student.contactVerifiedAt).toBeNull();
      else expect(student.contactVerifiedAt).toEqual(p.contactVerified ? student.enrolledAt : null);
    }
    expect(cohort.rows.students.some((s) => s.contactVerifiedAt)).toBe(true);
  });

  it("copies the session platform from the template", () => {
    expect(new Set(cohort.rows.sessions.map((s) => s.platform))).toEqual(
      new Set(["zoom", "google_meet"]),
    );
  });

  it("seeds the configured synthetic sales leads", () => {
    const cfg = input.config.sales_leads;
    if (!cfg) throw new Error("demo config defines sales_leads");
    const { leads } = cohort.rows;
    expect(leads).toHaveLength(cfg.total_leads);
    expect(new Set(leads.map((l) => l.id)).size).toBe(leads.length);
    expect(new Set(leads.map((l) => `${l.channel}:${l.chatId}`)).size).toBe(leads.length);
    const courseIds = new Set(cohort.rows.courses.map((c) => c.id));
    const asOf = wibInstant(cohort.referenceDate, "00:00").getTime();
    const domain = input.config.cohort.synthetic_contact_rules.email_domain;
    for (const lead of leads) {
      expect(lead.displayName).toMatch(/^Demo Lead \d{4}$/);
      expect(courseIds.has(lead.courseId)).toBe(true);
      expect(lead.email?.endsWith(`@${domain}`)).toBe(true);
      if (lead.channel === "whatsapp") {
        expect(isSyntheticPhone(lead.phoneE164 ?? "")).toBe(true);
        expect(lead.chatId).toBe(lead.phoneE164?.slice(1));
      } else {
        expect(lead.phoneE164).toBeNull();
        expect(lead.chatId).toMatch(/^synth_(web_)?lead_\d{4}$/);
      }
      const created = (lead.createdAt as Date).getTime();
      expect(created).toBeLessThan(asOf);
      expect(created).toBeGreaterThanOrEqual(asOf - cfg.followup_window_hours * 1.5 * 3_600_000);
      for (const later of [lead.bookedAt, lead.consentRevokedAt]) {
        if (later) {
          expect(later.getTime()).toBeGreaterThan(created);
          expect(later.getTime()).toBeLessThan(asOf);
        }
      }
      if (lead.consentRevokedAt) expect(lead.consentGrantedAt).toEqual(lead.createdAt);
      expect(lead.followedUpAt).toBeNull();
      const suppressed = cohort.rows.suppressions.some(
        (row) => row.channel === lead.channel && row.chatId === lead.chatId,
      );
      expect(suppressed).toBe(lead.consentRevokedAt !== null);
    }
    // Every follow-up state is represented: booked, consented, opted out and still open.
    expect(leads.some((l) => l.bookedAt)).toBe(true);
    expect(leads.some((l) => l.consentGrantedAt && !l.consentRevokedAt && !l.bookedAt)).toBe(true);
    expect(leads.some((l) => l.consentRevokedAt)).toBe(true);
  });

  it("agrees with the retention agent using actual sessions, consents and suppressions", () => {
    const { rows } = cohort;
    const now = wibInstant(cohort.referenceDate, "00:00");
    const byId = new Map(rows.sessions.map((s) => [s.id, s]));
    for (const p of cohort.profiles) {
      const student = rows.students.find((row) => row.id === p.studentId);
      const guardian = rows.guardians.find((row) => row.studentId === p.studentId);
      if (!student) throw new Error("student missing");
      const recipient = guardian ?? student;
      const chat =
        p.primaryChannel === "telegram"
          ? recipient.telegramChatId
          : p.primaryChannel === "whatsapp"
            ? recipient.phoneE164?.slice(1)
            : student.externalRef.replace("demo-stu-", "synth_web_");
      const suppressed = rows.suppressions.some(
        (row) => row.channel === p.primaryChannel && row.chatId === chat,
      );
      expect(suppressed).toBe(p.optedOut);
      const holdout = assignHoldout({
        studentId: student.id,
        seed: Number(input.config.seed),
        pct: input.config.retention_experiment.holdout_ratio,
      });
      expect(experimentArm(input.config.seed, student.id, 0.2)).toBe(
        holdout ? "holdout" : "treatment",
      );
      const result = evaluateRetentionEligibility(
        {
          studentId: StudentId(student.id),
          firstName: student.fullName,
          isMinor: !student.isAdult,
          courseTitle: p.courseId,
          timezone: "Asia/Jakarta",
          language: "id",
          conversationMode: "ai",
          lastRetentionOutreachAt: null,
          holdout,
          contact: {
            kind: guardian ? "guardian" : "student",
            firstName: recipient.fullName,
            // Adult verification now comes from the stored column, not the profile.
            verified: guardian ? !!guardian.verifiedAt : !!student.contactVerifiedAt,
            isAdult: !!guardian || !!student.isAdult,
            suppressed,
            retentionConsent: rows.consents.some(
              (c) =>
                c.subjectId === recipient.id &&
                c.channel === p.primaryChannel &&
                c.purpose === "retention_outreach" &&
                !c.revokedAt,
            ),
          },
          pauses: student.pausedUntil
            ? [
                {
                  startsAt: now,
                  endsAt: wibInstant(student.pausedUntil, "00:00"),
                  status: "approved",
                },
              ]
            : [],
          sessions: rows.attendance
            .filter((a) => a.studentId === student.id)
            .map((a) => {
              const session = byId.get(a.sessionId);
              if (!session) throw new Error("session missing");
              return {
                sessionId: SessionId(a.sessionId),
                scheduledAt: session.startsAt,
                attendance:
                  a.status === "present"
                    ? "attended"
                    : a.status === "absent"
                      ? "missed"
                      : "rescheduled",
              };
            }),
        },
        now,
      );
      expect(result.status, p.externalRef).toBe(
        p.retentionEligible ? (p.arm === "holdout" ? "holdout" : "eligible") : "ineligible",
      );
      expect(p.simulatedReturnWithinWindow !== undefined).toBe(p.retentionEligible);
    }
  });

  it("moves every session with an overridden reference date but keeps the ids", () => {
    const shifted = generateCohort(input, { referenceDate: "2027-03-01" });
    expect(shifted.rows.sessions.map((s) => s.id)).toEqual(cohort.rows.sessions.map((s) => s.id));
    expect(shifted.rows.sessions[0]?.startsAt.getTime()).not.toBe(
      cohort.rows.sessions[0]?.startsAt.getTime(),
    );
  });
});
