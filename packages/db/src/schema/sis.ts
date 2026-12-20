import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  customType,
  date,
  index,
  integer,
  pgSchema,
  primaryKey,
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
export const SESSION_PLATFORMS = ["zoom", "google_meet"] as const;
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
    /**
     * When an adult student's own contact was verified (FR-26a). Minors are reached through a
     * guardian, whose verification is `guardians.verified_at`; this stays null for them.
     */
    contactVerifiedAt: timestamp({ withTimezone: true }),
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
    /** Video platform of the live session; null for rows created before migration 0002. */
    platform: text(),
    status: text().notNull().default("scheduled"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("sessions_course_starts_idx").on(t.courseId, t.startsAt),
    check("sessions_status_check", inList("status", SESSION_STATUSES)),
    check("sessions_time_order_check", sql`ends_at > starts_at`),
    check(
      "sessions_platform_check",
      sql`platform is null or ${inList("platform", SESSION_PLATFORMS)}`,
    ),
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

export const LEAD_CHANNELS = ["web", "telegram", "whatsapp"] as const;

/**
 * Prospects who asked about a course (sales follow-up, RND 5). Synthetic only. `created_at` is the
 * inquiry time; `booked_at` and `followed_up_at` stop the one-message follow-up. Opt-outs live in
 * `app.suppressions` keyed by `(channel, chat_id)`, checked again before every send.
 */
export const leads = sis.table(
  "leads",
  {
    id: uuid().primaryKey().defaultRandom(),
    externalRef: text().unique("leads_external_ref"),
    displayName: text().notNull(),
    courseId: uuid()
      .notNull()
      .references(() => courses.id, { onDelete: "restrict" }),
    channel: text().notNull(),
    chatId: text().notNull(),
    phoneE164: text(),
    email: text(),
    locale: text().notNull().default("id-ID"),
    timezone: text().notNull().default("Asia/Jakarta"),
    /** Sales follow-up consent; revocation keeps the grant time for the audit trail. */
    consentGrantedAt: timestamp({ withTimezone: true }),
    consentRevokedAt: timestamp({ withTimezone: true }),
    createdAt: createdAt(),
    bookedAt: timestamp({ withTimezone: true }),
    followedUpAt: timestamp({ withTimezone: true }),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("leads_channel_chat").on(t.channel, t.chatId),
    index("leads_course_created_idx").on(t.courseId, t.createdAt),
    check("leads_channel_check", inList("channel", LEAD_CHANNELS)),
    check(
      "leads_consent_order_check",
      sql`consent_revoked_at is null or (consent_granted_at is not null and consent_revoked_at >= consent_granted_at)`,
    ),
  ],
);

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => "bytea" });

/**
 * Rows written by the synthetic seed, with a SHA-256 digest of their stored content. The seed
 * refuses to overwrite a row it does not own or whose digest changed (an operator edit), and
 * prunes only rows it owns. Managed by migration 0002; earlier seeds created it themselves.
 */
export const seedOwnership = sis.table(
  "seed_ownership",
  {
    tableName: text().notNull(),
    rowId: uuid().notNull(),
    rowHash: bytea().notNull(),
  },
  (t) => [primaryKey({ name: "seed_ownership_pkey", columns: [t.tableName, t.rowId] })],
);
