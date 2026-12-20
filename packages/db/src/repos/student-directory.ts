import {
  type ChannelKind,
  CourseId,
  err,
  ok,
  type Result,
  RetryableError,
  SessionId,
  type StudentId,
} from "@keel/core";
import { createIdentityRepo, type IdentityMatch } from "./identity.js";
import { conversationIdFor } from "./inbox.js";
import type { Queryable } from "./queryable.js";

/*
 * Shapes returned by the directory. They mirror the `StudentDirectory` port of `@keel/agents`
 * structurally (that package sits above this one), and the composition root assigns this repo to
 * the port, so the compiler checks the two stay identical.
 */

export interface DirectorySession {
  sessionId: SessionId;
  courseId: CourseId;
  courseTitle: string;
  sessionNumber: number;
  startsAt: Date;
  endsAt: Date;
  platform: "zoom" | "google_meet";
}

export type DirectoryAttendance = "attended" | "missed" | "rescheduled" | "cancelled" | "upcoming";

export interface DirectoryRetentionRecord {
  studentId: StudentId;
  firstName: string;
  isMinor: boolean;
  courseTitle: string;
  timezone: string;
  language: "id" | "en";
  contact: {
    kind: "student" | "guardian";
    firstName: string;
    verified: boolean;
    isAdult: boolean;
    retentionConsent: boolean;
    suppressed: boolean;
  } | null;
  sessions: { sessionId: SessionId; scheduledAt: Date; attendance: DirectoryAttendance }[];
  pauses: { startsAt: Date; endsAt: Date; status: "approved" | "pending" | "rejected" }[];
  lastRetentionOutreachAt: Date | null;
  holdout: boolean;
  conversationMode: "ai" | "human";
}

export type DirectoryLookupError = { kind: "not_found" } | { kind: "unavailable"; detail: string };

export interface PgStudentDirectory {
  /** Only a verified adult or a verified guardian of a minor may read a schedule. */
  resolve(channel: ChannelKind, chatId: string): Promise<IdentityMatch[]>;
  listUpcomingSessions(input: {
    studentId: StudentId;
    from: Date;
    limit: number;
  }): Promise<Result<DirectorySession[], DirectoryLookupError>>;
  getRetentionRecord(input: {
    studentId: StudentId;
    asOf: Date;
  }): Promise<Result<DirectoryRetentionRecord, DirectoryLookupError>>;
}

export interface StudentDirectoryDeps {
  sql: Queryable;
  /**
   * Holdout arm of a student (FR-26b). Injected because the assignment rule lives with the
   * retention agent; there is no persisted assignment table yet.
   */
  holdout?: (studentId: StudentId) => boolean;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_SESSIONS = 20;
/** Enough history for the "last N countable sessions" rule, bounded so one call stays small. */
const RETENTION_HISTORY = 50;

/** Connection-level failures of a read: nothing changed, so the step may run again. */
const TRANSIENT_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EPIPE",
  "CONNECT_TIMEOUT",
  "CONNECTION_CLOSED",
  "CONNECTION_ENDED",
  "CONNECTION_DESTROYED",
]);

function isTransient(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  const code = String((error as { code: unknown }).code);
  // SQLSTATE 08 connection exception, 53 insufficient resources, 57P0x shutdown / crash.
  return TRANSIENT_CODES.has(code) || /^(08|53)\d{3}$/.test(code) || /^57P0\d$/.test(code);
}

/**
 * Runs one read. Transient connection failures become `RetryableError` for the DBOS step; any
 * other failure is reported as `unavailable` with a static detail, never the driver message
 * (which can quote parameters).
 */
async function read<T>(
  fn: () => Promise<T>,
): Promise<Result<T, { kind: "unavailable"; detail: string }>> {
  try {
    return ok(await fn());
  } catch (error) {
    if (isTransient(error)) throw new RetryableError("student directory unavailable");
    return err({ kind: "unavailable", detail: "student directory query failed" });
  }
}

const firstName = (preferred: string | null, full: string) =>
  (preferred ?? full).trim().split(/\s+/)[0] ?? full;

const language = (locale: string): "id" | "en" => (/^en\b/i.test(locale) ? "en" : "id");

interface StudentRow {
  id: string;
  fullName: string;
  preferredName: string | null;
  isAdult: boolean;
  phone: string | null;
  telegramChatId: string | null;
  contactVerifiedAt: Date | null;
  locale: string;
  timezone: string;
  status: string;
  /** `paused_until` at 00:00 in the student's own timezone. */
  pauseEndsAt: Date | null;
}

interface GuardianRow {
  id: string;
  fullName: string;
  phone: string | null;
  telegramChatId: string | null;
  preferredChannel: string | null;
  verifiedAt: Date | null;
}

/** Chats a contact can be reached on: Telegram chat id and WhatsApp `wa_id` (digits only). */
function contactChats(person: { phone: string | null; telegramChatId: string | null }) {
  const chats: { channel: ChannelKind; chatId: string }[] = [];
  if (person.telegramChatId) chats.push({ channel: "telegram", chatId: person.telegramChatId });
  if (person.phone) chats.push({ channel: "whatsapp", chatId: person.phone.replace(/^\+/, "") });
  return chats;
}

/**
 * Read-only `StudentDirectory` over the `sis` schema. Every query is keyed by exactly one student
 * id, which the caller takes from the chat binding (`app.channel_identities` / the identity repo)
 * or from the retention scan, never from message text or model output. There is no search or
 * list method, and a malformed id is `not_found` without touching the database.
 */
export function createStudentDirectory(deps: StudentDirectoryDeps): PgStudentDirectory {
  const { sql } = deps;
  const identities = createIdentityRepo({ sql });

  return {
    async resolve(channel, chatId) {
      const matches = await identities.resolve(channel, chatId);
      const [match] = matches;
      // Check ambiguity before verification. A shared contact cannot choose between students.
      if (!match || matches.length !== 1) return [];
      const [verified] =
        match.kind === "student"
          ? await sql`select 1 from sis.students where id = ${match.studentId}
            and deleted_at is null and is_adult and contact_verified_at <= now()`
          : await sql`select 1 from sis.guardians g join sis.students s on s.id = g.student_id
            where g.id = ${match.guardianId} and s.id = ${match.studentId}
            and not s.is_adult and s.deleted_at is null and g.deleted_at is null and g.verified_at <= now()`;
      return verified ? matches : [];
    },
    async listUpcomingSessions({ studentId, from, limit }) {
      if (!UUID.test(studentId)) return err({ kind: "not_found" });
      const capped = Math.max(1, Math.min(MAX_SESSIONS, Math.floor(limit)));
      const result = await read(async () => {
        const [student] = await sql<{ id: string }[]>`
          select id from sis.students where id = ${studentId} and deleted_at is null`;
        if (!student) return null;
        return sql<
          {
            sessionId: string;
            courseId: string;
            courseTitle: string;
            sessionNumber: number;
            startsAt: Date;
            endsAt: Date;
            platform: string | null;
          }[]
        >`
          with mine as (
            -- The student's own sessions per course, numbered in time order. A rescheduled
            -- booking is replaced by its makeup booking, so it does not take a number.
            select s.id, c.id as course_id, c.title, s.starts_at, s.ends_at, s.platform,
                   s.status as session_status, b.status as booking_status,
                   row_number() over (partition by c.id order by s.starts_at, s.id)::int as n
            from sis.bookings b
            join sis.sessions s on s.id = b.session_id
            join sis.courses c on c.id = s.course_id
            where b.student_id = ${studentId} and b.status <> 'rescheduled'
          )
          select id as "sessionId", course_id as "courseId", title as "courseTitle",
                 n as "sessionNumber", starts_at as "startsAt", ends_at as "endsAt", platform
          from mine
          where booking_status = 'booked' and session_status = 'scheduled'
            and starts_at >= ${from.toISOString()}::timestamptz
          order by starts_at, id
          limit ${capped}`;
      });
      if (!result.ok) return result;
      if (result.value === null) return err({ kind: "not_found" });
      // The agent contract cannot represent an unknown platform. Hand off instead of
      // inventing a provider or silently hiding a booking.
      const sessions: DirectorySession[] = [];
      for (const row of result.value) {
        if (row.platform !== "zoom" && row.platform !== "google_meet")
          return err({ kind: "unavailable", detail: "session platform unavailable" });
        sessions.push({
          sessionId: SessionId(row.sessionId),
          courseId: CourseId(row.courseId),
          courseTitle: row.courseTitle,
          sessionNumber: Math.max(1, row.sessionNumber),
          startsAt: new Date(row.startsAt),
          endsAt: new Date(row.endsAt),
          platform: row.platform,
        });
      }
      return ok(sessions);
    },

    async getRetentionRecord({ studentId, asOf }) {
      if (!UUID.test(studentId)) return err({ kind: "not_found" });
      const result = await read(async () => {
        const [student] = await sql<StudentRow[]>`
          select id, full_name as "fullName", preferred_name as "preferredName",
                 is_adult as "isAdult", phone_e_164 as phone, telegram_chat_id as "telegramChatId",
                 contact_verified_at as "contactVerifiedAt", locale, timezone, status,
                 (paused_until::timestamp at time zone timezone) as "pauseEndsAt"
          from sis.students where id = ${studentId} and deleted_at is null`;
        if (!student) return null;

        const [guardian] = student.isAdult
          ? []
          : await sql<GuardianRow[]>`
              select id, full_name as "fullName", phone_e_164 as phone,
                     telegram_chat_id as "telegramChatId", preferred_channel as "preferredChannel",
                     verified_at as "verifiedAt"
              from sis.guardians
              where student_id = ${studentId} and deleted_at is null
              order by is_primary desc, verified_at nulls last, id
              limit 1`;

        const sessions = await sql<
          {
            sessionId: string;
            startsAt: Date;
            sessionStatus: string;
            bookingStatus: string;
            mark: string | null;
            courseTitle: string;
          }[]
        >`
          select s.id as "sessionId", s.starts_at as "startsAt", s.status as "sessionStatus",
                 b.status as "bookingStatus", a.status as mark, c.title as "courseTitle"
          from sis.bookings b
          join sis.sessions s on s.id = b.session_id
          join sis.courses c on c.id = s.course_id
          left join sis.attendance a on a.session_id = s.id and a.student_id = b.student_id
          where b.student_id = ${studentId} and s.starts_at <= ${asOf.toISOString()}::timestamptz
          order by s.starts_at desc, s.id
          limit ${RETENTION_HISTORY}`;

        const subject = student.isAdult
          ? { type: "student", id: student.id }
          : guardian
            ? { type: "guardian", id: guardian.id }
            : null;
        const contactPerson = student.isAdult ? student : (guardian ?? null);
        const chats = contactPerson ? contactChats(contactPerson) : [];

        const reachable = chats
          .filter(
            (chat) => !guardian?.preferredChannel || guardian.preferredChannel === chat.channel,
          )
          .map((chat) => chat.channel);
        const [consent] = subject
          ? await sql<{ granted: boolean }[]>`
              select exists (
                select 1 from sis.consents
                where subject_type = ${subject.type} and subject_id = ${subject.id}
                  and channel = any(${reachable}::text[])
                  and purpose = 'retention_outreach' and granted_at <= ${asOf.toISOString()}::timestamptz
                  and (revoked_at is null or revoked_at > ${asOf.toISOString()}::timestamptz)
              ) as granted`
          : [];

        const pairs = chats.map((chat) => `${chat.channel}:${chat.chatId}`);
        const conversationIds = chats.map((chat) => conversationIdFor(chat.channel, chat.chatId));
        const [facts] = await sql<
          { suppressed: boolean; human: boolean; lastOutreach: Date | null }[]
        >`
          select
            exists (select 1 from app.suppressions
                    where channel || ':' || chat_id = any(${pairs}::text[])) as suppressed,
            exists (select 1 from app.conversation_controls
                    where conversation_id = any(${conversationIds}::text[])
                      and mode = 'human') as human,
            (select max(sent_at) from app.outbox_messages
              where purpose like 'retention:%' and state = 'sent'
                and channel || ':' || chat_id = any(${pairs}::text[])) as "lastOutreach"`;

        return { student, guardian, sessions, consent, facts };
      });
      if (!result.ok) return result;
      if (result.value === null) return err({ kind: "not_found" });
      const { student, guardian, sessions, consent, facts } = result.value;

      const verifiedAt = student.isAdult ? student.contactVerifiedAt : guardian?.verifiedAt;
      const verified =
        !!verifiedAt && new Date(verifiedAt) <= asOf && student.status !== "inactive";
      const contact =
        student.isAdult || guardian
          ? {
              kind: student.isAdult ? ("student" as const) : ("guardian" as const),
              firstName: student.isAdult
                ? firstName(student.preferredName, student.fullName)
                : firstName(null, guardian?.fullName ?? ""),
              verified,
              // Guardians are adults by definition in the SIS.
              isAdult: true,
              retentionConsent: consent?.granted === true,
              suppressed: facts?.suppressed === true,
            }
          : null;

      // An approved pause runs until `paused_until` (00:00 in the student's timezone). The SIS
      // stores no start, so it starts at the first excused session that was not moved by a
      // reschedule, or now.
      const pauses: DirectoryRetentionRecord["pauses"] = [];
      if (student.status === "paused" && student.pauseEndsAt) {
        const excused = sessions
          .filter((s) => s.mark === "excused" && s.bookingStatus !== "rescheduled")
          .map((s) => new Date(s.startsAt).getTime());
        const startsAt = new Date(excused.length > 0 ? Math.min(...excused) : asOf.getTime());
        pauses.push({
          startsAt,
          endsAt: new Date(student.pauseEndsAt),
          status: "approved",
        });
      }

      const attendance = (row: (typeof sessions)[number]): DirectoryAttendance => {
        if (row.bookingStatus === "rescheduled") return "rescheduled";
        if (row.bookingStatus === "cancelled" || row.sessionStatus === "cancelled")
          return "cancelled";
        if (row.mark === "present") return "attended";
        if (row.mark === "absent") return "missed";
        // Excused without a reschedule is a paused session, and a session without a recorded
        // mark is unknown. Neither may count as a miss, so both map to a non-counting status.
        return "cancelled";
      };

      return ok({
        studentId,
        firstName: firstName(student.preferredName, student.fullName),
        isMinor: !student.isAdult,
        courseTitle: sessions[0]?.courseTitle ?? "",
        timezone: student.timezone,
        language: language(student.locale),
        contact,
        sessions: sessions.map((row) => ({
          sessionId: SessionId(row.sessionId),
          scheduledAt: new Date(row.startsAt),
          attendance: attendance(row),
        })),
        pauses,
        lastRetentionOutreachAt: facts?.lastOutreach ? new Date(facts.lastOutreach) : null,
        holdout: deps.holdout?.(studentId) !== false,
        conversationMode: facts?.human === true ? "human" : "ai",
      });
    },
  };
}
