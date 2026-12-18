import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  index,
  integer,
  pgSchema,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * Minimal student information system for the fictional Demo Academy (RND section 2). Filled only
 * with synthetic data by a seed script. A port allows swapping in a real SIS later.
 */
export const sis = pgSchema("sis");

const createdAt = () => timestamp({ withTimezone: true }).notNull().defaultNow();
const updatedAt = () =>
  timestamp({ withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date());

const inList = (column: string, values: readonly string[]) =>
  sql.raw(`${column} in (${values.map((value) => `'${value}'`).join(", ")})`);

export const STUDENT_STATUSES = ["active", "paused", "inactive"] as const;
export const SESSION_STATUSES = ["scheduled", "held", "cancelled"] as const;
export const BOOKING_STATUSES = ["booked", "rescheduled", "cancelled"] as const;
export const ATTENDANCE_STATUSES = ["present", "absent", "excused"] as const;
export const CONSENT_SUBJECTS = ["student", "guardian"] as const;
export const CONSENT_PURPOSES = [
  "service_messages",
  "retention_outreach",
  "sales_followup",
] as const;

export const students = sis.table(
  "students",
  {
    id: uuid().primaryKey().defaultRandom(),
    externalRef: text().unique("students_external_ref"),
    fullName: text().notNull(),
    preferredName: text(),
    birthDate: date({ mode: "string" }),
    /** Adult students are their own contact; minors are reached through a verified guardian. */
    isAdult: boolean().notNull().default(false),
    phoneE164: text(),
    telegramChatId: text(),
    email: text(),
    locale: text().notNull().default("id-ID"),
    timezone: text().notNull().default("Asia/Jakarta"),
    status: text().notNull().default("active"),
    pausedUntil: date({ mode: "string" }),
    enrolledAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp({ withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("students_status_idx").on(t.status),
    check("students_status_check", inList("status", STUDENT_STATUSES)),
  ],
);

export const guardians = sis.table(
  "guardians",
  {
    id: uuid().primaryKey().defaultRandom(),
    studentId: uuid()
      .notNull()
      .references(() => students.id, { onDelete: "cascade" }),
    fullName: text().notNull(),
    relationship: text().notNull(),
    phoneE164: text(),
    telegramChatId: text(),
    email: text(),
    preferredChannel: text(),
    isPrimary: boolean().notNull().default(false),
    verifiedAt: timestamp({ withTimezone: true }),
    deletedAt: timestamp({ withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("guardians_student_idx").on(t.studentId)],
);

export const courses = sis.table("courses", {
  id: uuid().primaryKey().defaultRandom(),
  code: text().notNull().unique("courses_code"),
  title: text().notNull(),
  description: text(),
  level: text(),
  priceIdr: integer().notNull(),
  sessionCount: integer().notNull(),
  active: boolean().notNull().default(true),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const sessions = sis.table(
  "sessions",
  {
    id: uuid().primaryKey().defaultRandom(),
    courseId: uuid()
      .notNull()
      .references(() => courses.id, { onDelete: "restrict" }),
    startsAt: timestamp({ withTimezone: true }).notNull(),
    endsAt: timestamp({ withTimezone: true }).notNull(),
    tutorName: text(),
    capacity: integer(),
    status: text().notNull().default("scheduled"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("sessions_course_starts_idx").on(t.courseId, t.startsAt),
    check("sessions_status_check", inList("status", SESSION_STATUSES)),
    check("sessions_time_order_check", sql`ends_at > starts_at`),
  ],
);

export const bookings = sis.table(
  "bookings",
  {
    id: uuid().primaryKey().defaultRandom(),
    studentId: uuid()
      .notNull()
      .references(() => students.id, { onDelete: "cascade" }),
    sessionId: uuid()
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    status: text().notNull().default("booked"),
    bookedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("bookings_student_session").on(t.studentId, t.sessionId),
    index("bookings_session_idx").on(t.sessionId),
    check("bookings_status_check", inList("status", BOOKING_STATUSES)),
  ],
);

export const attendance = sis.table(
  "attendance",
  {
    id: uuid().primaryKey().defaultRandom(),
    sessionId: uuid()
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    studentId: uuid()
      .notNull()
      .references(() => students.id, { onDelete: "cascade" }),
    status: text().notNull(),
    recordedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("attendance_session_student").on(t.sessionId, t.studentId),
    index("attendance_student_recorded_idx").on(t.studentId, t.recordedAt),
    check("attendance_status_check", inList("status", ATTENDANCE_STATUSES)),
  ],
);

/** Consent records per subject, purpose and channel. Revocation keeps the row (audit trail). */
export const consents = sis.table(
  "consents",
  {
    id: uuid().primaryKey().defaultRandom(),
    subjectType: text().notNull(),
    subjectId: uuid().notNull(),
    purpose: text().notNull(),
    channel: text().notNull(),
    grantedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp({ withTimezone: true }),
    source: text().notNull(),
    evidence: text(),
    createdAt: createdAt(),
  },
  (t) => [
    index("consents_subject_idx").on(t.subjectType, t.subjectId, t.purpose),
    check("consents_subject_type_check", inList("subject_type", CONSENT_SUBJECTS)),
    check("consents_purpose_check", inList("purpose", CONSENT_PURPOSES)),
  ],
);
