import type { SessionId } from "@keel/core";
import { fillPlaceholders, withOptOutFooter } from "../shared/outbound.js";
import { pricesGrounded } from "../shared/prices.js";
import type { Language } from "../shared/text.js";
import type { PauseRecord, RetentionRecord } from "../student-directory.js";
import type { AgentDecision } from "../types.js";

export interface RetentionPolicy {
  /** The most recent N countable sessions must all be missed. */
  minMissedSessions: number;
  frequencyCapDays: number;
}

export const DEFAULT_RETENTION_POLICY: RetentionPolicy = {
  minMissedSessions: 2,
  frequencyCapDays: 14,
};

export type IneligibleReason =
  | "not_enough_missed"
  | "approved_pause"
  | "no_contact"
  | "unverified_contact"
  | "minor_contact"
  | "no_consent"
  | "suppressed"
  | "human_takeover"
  | "frequency_cap";

export type RetentionEligibility =
  | { status: "eligible"; missedSessionIds: SessionId[] }
  | { status: "holdout"; missedSessionIds: SessionId[] }
  | { status: "ineligible"; reason: IneligibleReason };

const DAY_MS = 86_400_000;

function inApprovedPause(at: Date, pauses: readonly PauseRecord[]): boolean {
  return pauses.some(
    (pause) =>
      pause.status === "approved" &&
      at.getTime() >= pause.startsAt.getTime() &&
      at.getTime() < pause.endsAt.getTime(),
  );
}

/**
 * The retention eligibility rule (RND 5, FR-26a), as a pure function over SIS data.
 *
 * 1. Count only past sessions that were attended or missed: rescheduled and cancelled sessions,
 *    future sessions, and sessions inside an approved pause do not count.
 * 2. The most recent `minMissedSessions` counted sessions must all be missed ("stopped
 *    attending"); one attendance in between resets it.
 * 3. No approved pause is active now.
 * 4. The recipient is a verified adult with retention consent and no suppression. A minor's
 *    outreach must go to a guardian.
 * 5. The conversation is not under human control, and there was no retention outreach in the
 *    last `frequencyCapDays`.
 * 6. Holdout students pass every rule above but are reported as `holdout` and never contacted,
 *    so treatment and holdout share one definition of eligibility.
 */
export function evaluateRetentionEligibility(
  record: RetentionRecord,
  now: Date,
  policy: RetentionPolicy = DEFAULT_RETENTION_POLICY,
): RetentionEligibility {
  const minimum = Math.max(2, policy.minMissedSessions);
  const counted = record.sessions
    .filter(
      (session) =>
        session.scheduledAt.getTime() <= now.getTime() &&
        (session.attendance === "attended" || session.attendance === "missed") &&
        !inApprovedPause(session.scheduledAt, record.pauses),
    )
    .sort((a, b) => b.scheduledAt.getTime() - a.scheduledAt.getTime())
    .slice(0, minimum);
  if (
    counted.length !== minimum ||
    new Set(counted.map((session) => session.sessionId)).size !== minimum ||
    counted.some((session) => session.attendance !== "missed")
  ) {
    return { status: "ineligible", reason: "not_enough_missed" };
  }
  if (inApprovedPause(now, record.pauses))
    return { status: "ineligible", reason: "approved_pause" };

  const contact = record.contact;
  if (contact === null) return { status: "ineligible", reason: "no_contact" };
  if (!contact.verified) return { status: "ineligible", reason: "unverified_contact" };
  if (!contact.isAdult || (record.isMinor && contact.kind !== "guardian")) {
    return { status: "ineligible", reason: "minor_contact" };
  }
  if (!contact.retentionConsent) return { status: "ineligible", reason: "no_consent" };
  if (contact.suppressed) return { status: "ineligible", reason: "suppressed" };
  if (record.conversationMode === "human") {
    return { status: "ineligible", reason: "human_takeover" };
  }
  if (
    record.lastRetentionOutreachAt !== null &&
    !(
      now.getTime() - record.lastRetentionOutreachAt.getTime() >=
      Math.max(14, policy.frequencyCapDays) * DAY_MS
    )
  ) {
    return { status: "ineligible", reason: "frequency_cap" };
  }

  const missedSessionIds = counted.map((session) => session.sessionId);
  return record.holdout
    ? { status: "holdout", missedSessionIds }
    : { status: "eligible", missedSessionIds };
}

/**
 * Deterministic holdout assignment (FR-26b): FNV-1a over `seed:studentId`, compared with `pct`
 * (0 to 1). The scan calls it once at first eligibility and stores the result immutably.
 */
export function assignHoldout(input: { studentId: string; seed: number; pct: number }): boolean {
  let hash = 0x811c9dc5;
  for (const char of `${input.seed}:${input.studentId}`) {
    hash ^= char.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % 10_000 < Math.round(input.pct * 10_000);
}

export type RetentionReason =
  | IneligibleReason
  | "holdout"
  | "student_not_found"
  | "sis_unavailable"
  | "draft_ready"
  | "template_fallback";

export interface RetentionDecision extends AgentDecision<RetentionReason> {
  /** Absent only when the SIS record could not be read. */
  eligibility?: RetentionEligibility;
}

function greeting(name: string, language: Language): string {
  return language === "en" ? `Hi ${name},` : `Halo ${name},`;
}

/** Used when the model fails or drafts something unsafe. Staff still review it. */
export function fallbackBody(recipient: "student" | "guardian", language: Language): string {
  if (language === "en") {
    return recipient === "guardian"
      ? "we noticed {nama_siswa} has missed the last few live sessions. Is everything okay? We are happy to share the recordings or find a schedule that works better."
      : "we noticed you have missed the last few live sessions. Is everything okay? We are happy to share the recordings or find a schedule that works better.";
  }
  return recipient === "guardian"
    ? "kami perhatikan {nama_siswa} belum hadir di beberapa sesi live terakhir. Semoga semuanya baik-baik saja. Kami siap membagikan rekaman kelas atau membantu mencari jadwal yang lebih cocok."
    : "kami perhatikan Anda belum hadir di beberapa sesi live terakhir. Semoga semuanya baik-baik saja. Kami siap membagikan rekaman kelas atau membantu mencari jadwal yang lebih cocok.";
}

/**
 * Turns a model body into the staff-facing proposal: greeting with the recipient's first name,
 * the student's name filled in, opt-out footer. Returns `null` if the draft is unsafe (states a
 * price, uses an unknown placeholder, or carries markup).
 */
export function composeCheckIn(body: string, record: RetentionRecord): string | null {
  const contact = record.contact;
  if (contact === null || body.trim().length === 0) return null;
  if (/[<>]/.test(body) || !pricesGrounded(body, [])) return null;
  const filled = fillPlaceholders(body.trim(), { nama_siswa: record.firstName });
  if (filled === null) return null;
  return withOptOutFooter(
    `${greeting(contact.firstName, record.language)} ${filled}`,
    record.language,
  );
}
