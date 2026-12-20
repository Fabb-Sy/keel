import { createHash } from "node:crypto";
import { OutboxKey } from "@keel/core";
import type { OutboxEnqueueInput } from "@keel/db/repos";
import { isStaffReference, type StaffNotifier } from "./ports.js";
import type { SendResult } from "./send.js";
import { ClaimReleasedError } from "./send-errors.js";

/** Outbox purpose of staff alerts. Exempt from proactive-outreach guards (see `guards.ts`). */
export const STAFF_ALERT_PURPOSE = "staff:alert";

const TITLES: Record<Parameters<StaffNotifier["notify"]>[0]["kind"], string> = {
  handoff: "Handoff: a customer needs a staff reply",
  unknown_send: "Delivery unknown: check whether a message arrived",
  send_failed: "Send failed: a reply was not delivered",
  pending_expired: "Approval expired without a decision",
};

/** Business key of one alert: the same alert for the same reference is delivered once. */
export const staffAlertKey = (kind: string, ref: string) =>
  `staff:${kind}:${isStaffReference(ref) ? ref : createHash("sha256").update(ref).digest("hex")}`;

/** Alert text: kind, reference and a fixed summary. Never a customer message body. */
export function staffAlertText(input: Parameters<StaffNotifier["notify"]>[0]): string {
  const lines = [`[Keel] ${TITLES[input.kind]}`];
  if (isStaffReference(input.ref)) lines.push(`Ref: ${input.ref}`);
  // A pending-action kind or provider error may contain arbitrary text.
  if (
    input.kind === "handoff" &&
    /^handoff requested \((?:user_requested_handoff|dispute|refund_request|privacy_request|policy_exception|low_confidence|missing_evidence|unverified_price|llm_error|knowledge_unavailable|schedule_unavailable|agent_error|agent_unavailable)(?:, ESC-(?:ADMIN|DISPUTE|REFUND|PRIVACY|TECH))?\)$/.test(
      input.summary,
    )
  )
    lines.push(input.summary);
  return lines.join("\n");
}

export interface OutboxStaffNotifierDeps {
  /** Telegram staff chat (`TELEGRAM_STAFF_CHAT_ID`). */
  chatId: string;
  outbox: {
    enqueue(input: OutboxEnqueueInput): Promise<unknown>;
    failPending(key: OutboxKey, reason: string): Promise<boolean>;
  };
  /**
   * One claimed send attempt for an outbox key (`Sender.attempt`). The alert is a best-effort
   * side channel: one attempt, no retries of its own.
   */
  attempt(key: OutboxKey): Promise<SendResult>;
  /** Always called first, so an alert is never lost when Telegram delivery fails. */
  fallback: StaffNotifier;
  logger: { warn(obj: Record<string, unknown>, msg: string): void };
}

/**
 * Staff alerts to the Telegram staff chat through the outbox (RND 3.6: Telegram is the staff
 * channel). The alert gets an idempotent outbox key, so a retried step or a replayed workflow
 * never alerts twice, and it goes through the same claim protocol and dispatch guards as every
 * other send, including the outbound kill switch. The log notifier always runs first.
 */
export function createOutboxStaffNotifier(deps: OutboxStaffNotifierDeps): StaffNotifier {
  return {
    async notify(input) {
      await deps.fallback.notify(input);
      // An alert about an alert row stays in the log, so a failing staff chat cannot loop.
      if (input.ref.startsWith("staff:")) return;
      const key = OutboxKey(staffAlertKey(input.kind, input.ref));
      try {
        await deps.outbox.enqueue({
          key,
          channel: "telegram",
          chatId: deps.chatId,
          body: staffAlertText(input),
          purpose: STAFF_ALERT_PURPOSE,
          conversationId: null,
        });
        const result = await deps.attempt(key);
        if (result.state !== "sent" && result.claimed) {
          deps.logger.warn(
            { alert: input.kind, outboxKey: key, state: result.state },
            "staff alert not delivered to the staff chat",
          );
        }
      } catch (error) {
        if (error instanceof ClaimReleasedError) {
          // This best-effort attempt has no retry workflow to consume a released claim.
          await deps.outbox.failPending(key, "pre_send_retries_exhausted").catch(() => false);
        }
        deps.logger.warn({ alert: input.kind, outboxKey: key }, "staff alert delivery failed");
      }
    },
  };
}
