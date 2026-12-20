import { randomUUID } from "node:crypto";
import { isRetryableError, StudentId } from "@keel/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createStudentDirectory } from "../../src/repos/index.js";
import { startMigratedDb, type TestDb } from "./helpers.js";

const NOW = new Date("2027-03-10T03:00:00Z");
const DAY = 86_400_000;
const at = (days: number) => new Date(NOW.getTime() + days * DAY);
const ts = (date: Date) => date.toISOString();

describe("Postgres student directory", () => {
  let t: TestDb;
  const course = randomUUID();
  const otherCourse = randomUUID();
  const adult = randomUUID();
  const minor = randomUUID();
  const guardian = randomUUID();
  const stranger = randomUUID();
  const paused = randomUUID();
  // Past sessions, oldest first, then two upcoming sessions.
  const past = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const upcoming = [randomUUID(), randomUUID()];
  const strangerSession = randomUUID();

  beforeAll(async () => {
    t = await startMigratedDb();
    const sql = t.db.sql;
    await sql`insert into sis.courses (id, code, title, price_idr, session_count) values
      (${course}, 'DIR-101', 'Demo Data Basics', 750000, 8),
      (${otherCourse}, 'DIR-202', 'Demo Design Lab', 650000, 8)`;
    const sessions = [
      ...past.map((id, i) => ({ id, course, startsAt: at(-12 + i * 3), status: "held" })),
      ...upcoming.map((id, i) => ({ id, course, startsAt: at(2 + i * 3), status: "scheduled" })),
      { id: strangerSession, course: otherCourse, startsAt: at(1), status: "scheduled" },
    ];
    for (const s of sessions) {
      await sql`insert into sis.sessions (id, course_id, starts_at, ends_at, status, platform)
        values (${s.id}, ${s.course}, ${ts(s.startsAt)}::timestamptz,
                ${ts(new Date(s.startsAt.getTime() + 90 * 60_000))}::timestamptz,
                ${s.status}, ${s.id === upcoming[1] ? "google_meet" : "zoom"})`;
    }
    await sql`insert into sis.students
      (id, full_name, preferred_name, is_adult, phone_e_164, telegram_chat_id, contact_verified_at, locale)
      values
      (${adult}, 'Demo Student 0001', 'Demo-0001', true, '+6200001100001', 'synth_learner_0001', ${ts(at(-30))}::timestamptz, 'id-ID'),
      (${minor}, 'Demo Student 0002', null, false, null, null, null, 'en-US'),
      (${stranger}, 'Demo Student 0003', null, true, '+6200001100003', null, ${ts(at(-30))}::timestamptz, 'id-ID')`;
    await sql`insert into sis.students (id, full_name, is_adult, status, paused_until, timezone)
      values (${paused}, 'Demo Student 0004', true, 'paused', '2027-03-20', 'Asia/Jakarta')`;
    await sql`insert into sis.guardians
      (id, student_id, full_name, relationship, phone_e_164, telegram_chat_id, is_primary, verified_at)
      values (${guardian}, ${minor}, 'Demo Guardian 0002', 'parent', '+6200002100002',
              'synth_learner_g0002', true, ${ts(at(-20))}::timestamptz)`;

    const book = async (student: string, session: string, status = "booked") =>
      sql`insert into sis.bookings (student_id, session_id, status) values (${student}, ${session}, ${status})`;
    const mark = async (student: string, session: string, status: string) =>
      sql`insert into sis.attendance (student_id, session_id, status) values (${student}, ${session}, ${status})`;
    for (const id of [...past, ...upcoming]) await book(adult, id);
    await mark(adult, past[0] as string, "present");
    await mark(adult, past[1] as string, "absent");
    await mark(adult, past[2] as string, "absent");
    // The latest past session was rescheduled: it is neither attended nor missed.
    await t.db.sql`update sis.bookings set status = 'rescheduled'
      where student_id = ${adult} and session_id = ${past[3] as string}`;
    await mark(adult, past[3] as string, "excused");
    for (const id of [past[2], past[3], upcoming[0]] as string[]) await book(minor, id);
    await mark(minor, past[2] as string, "absent");
    await mark(minor, past[3] as string, "absent");
    await book(stranger, strangerSession);
    for (const id of past.slice(2) as string[]) await book(paused, id);
    await mark(paused, past[2] as string, "excused");
    await mark(paused, past[3] as string, "excused");

    await sql`insert into sis.consents (subject_type, subject_id, purpose, channel, granted_at, source)
      values ('student', ${adult}, 'retention_outreach', 'telegram', ${ts(at(-30))}::timestamptz, 'test'),
             ('guardian', ${guardian}, 'retention_outreach', 'telegram', ${ts(at(-30))}::timestamptz, 'test')`;
    await sql`insert into sis.consents (subject_type, subject_id, purpose, channel, granted_at, revoked_at, source)
      values ('student', ${stranger}, 'retention_outreach', 'whatsapp', ${ts(at(-30))}::timestamptz, ${ts(at(-1))}::timestamptz, 'test')`;
    await sql`insert into app.suppressions (channel, chat_id, reason, source)
      values ('whatsapp', '62000021000020', 'opt_out', 'test')`;
    await sql`insert into app.conversation_controls (conversation_id, channel, chat_id, mode, set_by, reason)
      values ('telegram:synth_learner_g0002', 'telegram', 'synth_learner_g0002', 'human', 'staff', 'test')`;
    await sql`insert into app.outbox_messages (key, channel, account_id, chat_id, body, purpose, state, sent_at)
      values ('retention:dir-test', 'telegram', 'bot', 'synth_learner_0001', 'check-in', 'retention:checkin', 'sent', ${ts(at(-5))}::timestamptz),
             ('reply:dir-test', 'telegram', 'bot', 'synth_learner_0001', 'hi', 'support:reply', 'sent', ${ts(at(-1))}::timestamptz)`;
  }, 180_000);

  afterAll(async () => {
    await t?.stop();
  });

  const directory = () =>
    createStudentDirectory({ sql: t.db.sql, holdout: (id) => id === StudentId(minor) });

  it("requires verification, a matching role and a unique active binding", async () => {
    const dir = directory();
    const chatId = "synth_learner_g0002";
    await t.db.sql`update sis.guardians set verified_at = now() where id = ${guardian}`;
    expect(await dir.resolve("telegram", chatId)).toEqual([
      { kind: "guardian", guardianId: guardian, studentId: minor },
    ]);
    await t.db.sql`update sis.students set telegram_chat_id = ${chatId} where id = ${minor}`;
    expect(await dir.resolve("telegram", chatId)).toEqual([]);
    await t.db
      .sql`update sis.guardians set verified_at = null, telegram_chat_id = null where id = ${guardian}`;
    expect(await dir.resolve("telegram", chatId)).toEqual([]);
    await t.db.sql`update sis.students set telegram_chat_id = null where id = ${minor}`;
    await t.db.sql`update sis.guardians set telegram_chat_id = ${chatId} where id = ${guardian}`;
    expect(await dir.resolve("telegram", chatId)).toEqual([]);
    await t.db.sql`update sis.guardians set verified_at = ${ts(at(-20))} where id = ${guardian}`;
  });

  it("lists only the bound student's upcoming booked sessions, numbered and in order", async () => {
    const result = await directory().listUpcomingSessions({
      studentId: StudentId(adult),
      from: NOW,
      limit: 5,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.map((s) => s.sessionId)).toEqual(upcoming);
    expect(result.value.map((s) => s.sessionNumber)).toEqual([4, 5]);
    expect(result.value.map((s) => s.platform)).toEqual(["zoom", "google_meet"]);
    expect(result.value[0]?.courseTitle).toBe("Demo Data Basics");
    expect(result.value.some((s) => s.sessionId === strangerSession)).toBe(false);

    const limited = await directory().listUpcomingSessions({
      studentId: StudentId(adult),
      from: NOW,
      limit: 1,
    });
    expect(limited.ok && limited.value).toHaveLength(1);
  });

  it("fails closed on a missing platform and without a holdout assignment", async () => {
    const dir = createStudentDirectory({ sql: t.db.sql });
    const record = await dir.getRetentionRecord({ studentId: StudentId(adult), asOf: NOW });
    expect(record.ok && record.value.holdout).toBe(true);
    await t.db.sql`update sis.sessions set platform = null where id = ${strangerSession}`;
    expect(
      await dir.listUpcomingSessions({ studentId: StudentId(stranger), from: NOW, limit: 2 }),
    ).toMatchObject({ ok: false, error: { kind: "unavailable" } });
  });

  it("returns not_found for unknown, deleted or malformed ids without leaking anything", async () => {
    const dir = directory();
    for (const id of [randomUUID(), "Demo Student 0001", "' or 1=1 --"]) {
      expect(
        await dir.listUpcomingSessions({ studentId: StudentId(id), from: NOW, limit: 5 }),
      ).toEqual({ ok: false, error: { kind: "not_found" } });
      expect(await dir.getRetentionRecord({ studentId: StudentId(id), asOf: NOW })).toEqual({
        ok: false,
        error: { kind: "not_found" },
      });
    }
    await t.db.sql`update sis.students set deleted_at = now() where id = ${stranger}`;
    expect(
      await dir.listUpcomingSessions({ studentId: StudentId(stranger), from: NOW, limit: 5 }),
    ).toEqual({ ok: false, error: { kind: "not_found" } });
    await t.db.sql`update sis.students set deleted_at = null where id = ${stranger}`;
  });

  it("builds an adult retention record from SIS facts", async () => {
    const result = await directory().getRetentionRecord({ studentId: StudentId(adult), asOf: NOW });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const record = result.value;
    expect(record).toMatchObject({
      studentId: adult,
      firstName: "Demo-0001",
      isMinor: false,
      courseTitle: "Demo Data Basics",
      timezone: "Asia/Jakarta",
      language: "id",
      contact: {
        kind: "student",
        firstName: "Demo-0001",
        verified: true,
        isAdult: true,
        retentionConsent: true,
        suppressed: false,
      },
      pauses: [],
      holdout: false,
      conversationMode: "ai",
    });
    expect(record.lastRetentionOutreachAt).toEqual(at(-5));
    expect(record.sessions.map((s) => [s.sessionId, s.attendance])).toEqual([
      [past[3], "rescheduled"],
      [past[2], "missed"],
      [past[1], "missed"],
      [past[0], "attended"],
    ]);
  });

  it("routes a minor's record through the verified guardian, with takeover and holdout", async () => {
    const result = await directory().getRetentionRecord({ studentId: StudentId(minor), asOf: NOW });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toMatchObject({
      isMinor: true,
      language: "en",
      contact: {
        kind: "guardian",
        firstName: "Demo",
        verified: true,
        isAdult: true,
        retentionConsent: true,
        suppressed: false,
      },
      holdout: true,
      conversationMode: "human",
      lastRetentionOutreachAt: null,
    });
  });

  it("reports revoked consent, unverified contacts, suppression and approved pauses", async () => {
    const dir = directory();
    await t.db.sql`insert into app.suppressions (channel, chat_id, reason, source)
      values ('whatsapp', '62000011000030', 'opt_out', 'test')`;
    await t.db
      .sql`update sis.students set phone_e_164 = '+62000011000030', contact_verified_at = null
      where id = ${stranger}`;
    const stranded = await dir.getRetentionRecord({ studentId: StudentId(stranger), asOf: NOW });
    expect(stranded.ok && stranded.value.contact).toMatchObject({
      verified: false,
      retentionConsent: false,
      suppressed: true,
    });

    const pausedRecord = await dir.getRetentionRecord({ studentId: StudentId(paused), asOf: NOW });
    expect(pausedRecord.ok).toBe(true);
    if (!pausedRecord.ok) return;
    expect(pausedRecord.value.pauses).toEqual([
      // 2027-03-20 00:00 in Asia/Jakarta (UTC+7).
      { startsAt: at(-6), endsAt: new Date("2027-03-19T17:00:00Z"), status: "approved" },
    ]);
    expect(pausedRecord.value.sessions.every((s) => s.attendance === "cancelled")).toBe(true);
    expect(pausedRecord.value.contact).toMatchObject({ verified: false });
  });

  it("rejects future verification and consent for an unreachable channel, with no minor fallback", async () => {
    await t.db
      .sql`update sis.guardians set verified_at = ${ts(at(1))}, telegram_chat_id = null where id = ${guardian}`;
    const read = () => directory().getRetentionRecord({ studentId: StudentId(minor), asOf: NOW });
    const future = await read();
    expect(future.ok && future.value.contact).toMatchObject({
      verified: false,
      retentionConsent: false,
    });
    await t.db.sql`update sis.guardians set deleted_at = now() where id = ${guardian}`;
    const orphan = await read();
    expect(orphan.ok && orphan.value.contact).toBeNull();
  });

  it("throws RetryableError when the connection fails, and never echoes driver text", async () => {
    const broken = createStudentDirectory({
      sql: (() => {
        throw Object.assign(new Error("connect ECONNREFUSED 10.0.0.1:5432 user=keel"), {
          code: "ECONNREFUSED",
        });
      }) as unknown as typeof t.db.sql,
      holdout: () => false,
    });
    await expect(
      broken.listUpcomingSessions({ studentId: StudentId(adult), from: NOW, limit: 5 }),
    ).rejects.toSatisfy(isRetryableError);

    const failing = createStudentDirectory({
      sql: (() => {
        throw Object.assign(new Error("syntax error near secret"), { code: "42601" });
      }) as unknown as typeof t.db.sql,
      holdout: () => false,
    });
    const result = await failing.getRetentionRecord({ studentId: StudentId(adult), asOf: NOW });
    expect(result).toEqual({
      ok: false,
      error: { kind: "unavailable", detail: "student directory query failed" },
    });
  });
});
