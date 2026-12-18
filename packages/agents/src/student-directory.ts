import type { CourseId, Result, SessionId, StudentId } from "@keel/core";

/** A future live session of one student, already resolved to course and platform. */
export interface ScheduledSession {
  sessionId: SessionId;
  courseId: CourseId;
  courseTitle: string;
  sessionNumber: number;
  startsAt: Date;
  endsAt: Date;
  platform: "zoom" | "google_meet";
}

export type AttendanceStatus = "attended" | "missed" | "rescheduled" | "cancelled" | "upcoming";

export interface PastOrPlannedSession {
  sessionId: SessionId;
  scheduledAt: Date;
  attendance: AttendanceStatus;
}

export interface PauseRecord {
  startsAt: Date;
  endsAt: Date;
  status: "approved" | "pending" | "rejected";
}

/** The person a proactive message would go to: the adult student or a guardian. */
export interface ContactRecord {
  kind: "student" | "guardian";
  firstName: string;
  verified: boolean;
  isAdult: boolean;
  retentionConsent: boolean;
  suppressed: boolean;
}

/** The SIS facts the retention rule needs about one student, and nothing more. */
export interface RetentionRecord {
  studentId: StudentId;
  firstName: string;
  isMinor: boolean;
  courseTitle: string;
  /** IANA timezone of the recipient, for quiet hours. */
  timezone: string;
  language: "id" | "en";
  contact: ContactRecord | null;
  sessions: PastOrPlannedSession[];
  pauses: PauseRecord[];
  lastRetentionOutreachAt: Date | null;
  /** Immutable holdout assignment made at first eligibility (FR-26b). */
  holdout: boolean;
  conversationMode: "ai" | "human";
}

export type StudentLookupError = { kind: "not_found" } | { kind: "unavailable"; detail: string };

/**
 * Scoped, read-only access to student data (the `sis` schema or a future SIS connector).
 * Every method takes exactly one student id, and callers pass the id bound to the chat or chosen
 * by the scan, never an id taken from message text or model output. There is no search, list or
 * raw query method on purpose. Adapters throw `RetryableError` for transient failures.
 */
export interface StudentDirectory {
  listUpcomingSessions(input: {
    studentId: StudentId;
    from: Date;
    limit: number;
  }): Promise<Result<ScheduledSession[], StudentLookupError>>;
  getRetentionRecord(input: {
    studentId: StudentId;
    asOf: Date;
  }): Promise<Result<RetentionRecord, StudentLookupError>>;
}
