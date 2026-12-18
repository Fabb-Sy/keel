import type { KnowledgeHit } from "@keel/core";
import { unsafeReply } from "../shared/evidence.js";
import { withOptOutFooter } from "../shared/outbound.js";
import { pricesGrounded } from "../shared/prices.js";
import type { Language } from "../shared/text.js";
import {
  type DailyWindow,
  DEFAULT_QUIET_HOURS,
  isWithinQuietHours,
  nextAllowedSendTime,
} from "../shared/time.js";
import type { AgentDecision } from "../types.js";
import type { SalesFollowUpContext } from "./schema.js";

export type SalesFollowUpReason =
  | "opted_out"
  | "already_booked"
  | "human_takeover"
  | "no_consent"
  | "already_followed_up"
  | "too_early"
  | "window_expired"
  | "quiet_hours"
  | "knowledge_unavailable"
  | "follow_up"
  | "template_fallback";

export type SalesFollowUpDecision = AgentDecision<SalesFollowUpReason>;

export interface SalesFollowUpPolicy {
  /** Earliest follow-up after the inquiry, in hours. */
  minDelayHours: number;
  /** Latest follow-up after the inquiry, in hours (`sales_leads.followup_window_hours`). */
  windowHours: number;
  maxFollowUps: number;
  quietHours: DailyWindow;
}

export const DEFAULT_SALES_POLICY: SalesFollowUpPolicy = {
  minDelayHours: 24,
  windowHours: 48,
  maxFollowUps: 1,
  quietHours: DEFAULT_QUIET_HOURS,
};

const HOUR_MS = 3_600_000;

export type Gate = { open: true } | { open: false; reason: SalesFollowUpReason; deferUntil?: Date };

/**
 * Whether a follow-up may be sent to this lead now. Pure: the worker runs it again as a dispatch
 * guard immediately before the send, because the lead may book or opt out in between.
 */
export function salesGate(
  lead: SalesFollowUpContext["lead"],
  now: Date,
  policy: SalesFollowUpPolicy = DEFAULT_SALES_POLICY,
): Gate {
  if (lead.optedOut) return { open: false, reason: "opted_out" };
  if (lead.booked) return { open: false, reason: "already_booked" };
  if (lead.conversationMode === "human") return { open: false, reason: "human_takeover" };
  if (!lead.salesConsent) return { open: false, reason: "no_consent" };
  if (lead.followUpsSent >= 1 || lead.followUpsSent >= policy.maxFollowUps) {
    return { open: false, reason: "already_followed_up" };
  }

  const opensAt = new Date(lead.inquiredAt.getTime() + policy.minDelayHours * HOUR_MS);
  const closesAt = new Date(lead.inquiredAt.getTime() + policy.windowHours * HOUR_MS);
  if (now.getTime() >= closesAt.getTime()) return { open: false, reason: "window_expired" };

  const earliest = now.getTime() < opensAt.getTime() ? opensAt : now;
  const allowed = nextAllowedSendTime(earliest, lead.timezone, policy.quietHours);
  if (allowed.getTime() >= closesAt.getTime()) return { open: false, reason: "window_expired" };
  if (earliest === opensAt) return { open: false, reason: "too_early", deferUntil: allowed };
  if (isWithinQuietHours(now, lead.timezone, policy.quietHours)) {
    return { open: false, reason: "quiet_hours", deferUntil: allowed };
  }
  return { open: true };
}

function greeting(firstName: string | null, language: Language): string {
  if (language === "en") return firstName === null ? "Hi," : `Hi ${firstName},`;
  return firstName === null ? "Halo," : `Halo ${firstName},`;
}

/** Greeting, body, opt-out footer. The name is added here, so it never enters the prompt. */
export function composeFollowUp(body: string, lead: SalesFollowUpContext["lead"]): string {
  return withOptOutFooter(
    `${greeting(lead.firstName, lead.language)} ${body.trim()}`,
    lead.language,
  );
}

/** Used when the model fails or drafts something unsafe. States no price at all. */
export function fallbackBody(lead: SalesFollowUpContext["lead"]): string {
  return lead.language === "en"
    ? `you recently asked about the ${lead.courseTitle} class at Demo Academy. If you are still interested, reply to this message and we will help you register.`
    : `Anda sempat menanyakan kelas ${lead.courseTitle} di Demo Academy. Jika masih berminat, balas pesan ini dan kami bantu proses pendaftarannya.`;
}

export type DraftCheck = { ok: true } | { ok: false; detail: string };

/** Use only rows where both the title and the code match this lead. */
export function coursePriceEvidence(
  hits: readonly KnowledgeHit[],
  lead: SalesFollowUpContext["lead"],
): string[] {
  return hits
    .flatMap((hit) => hit.excerpt.split("\n"))
    .filter((line) => {
      const [, code, title] = line.split("|");
      return (
        code?.trim().toLowerCase() === lead.courseId.toLowerCase() &&
        title?.trim().toLowerCase() === lead.courseTitle.toLowerCase()
      );
    });
}

export function checkDraft(
  body: string,
  hits: readonly KnowledgeHit[],
  lead: SalesFollowUpContext["lead"],
): DraftCheck {
  if (body.trim().length === 0) return { ok: false, detail: "empty" };
  if (unsafeReply(body) || /\b(?:discount|diskon|promo|voucher|gratis|free)\b|%/i.test(body))
    return { ok: false, detail: "markup" };
  if (!pricesGrounded(body, coursePriceEvidence(hits, lead))) {
    return { ok: false, detail: "unverified_price" };
  }
  return { ok: true };
}
