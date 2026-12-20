import type { ChannelKind } from "@keel/core";
import { conversationIdFor, type OutboxRow } from "@keel/db/repos";
import type { ChannelRegistry } from "./ports.js";
import { STAFF_ALERT_PURPOSE } from "./staff-notifier.js";

export type GuardDecision = { ok: true } | { ok: false; reason: string };

/** A single dispatch guard; returns a cancellation reason, or `null` to allow the send. */
export type DispatchGuard = (row: OutboxRow) => Promise<string | null>;

/** Splits an outbox purpose `<agent>:<kind>` (for example `support:reply`). */
export function parsePurpose(purpose: string): { agent: string; kind: string } {
  const index = purpose.indexOf(":");
  return index === -1
    ? { agent: purpose, kind: "reply" }
    : { agent: purpose.slice(0, index), kind: purpose.slice(index + 1) };
}

export interface DispatchGuardDeps {
  suppressions: { isSuppressed(channel: ChannelKind, chatId: string): Promise<boolean> };
  conversations: { getMode(conversationId: string): Promise<"agent" | "human"> };
  /** Effective outbound switch: env `OUTBOUND_ENABLED` AND global AND per-agent runtime flags. */
  flags: { outboundEnabled(agent?: string): Promise<boolean> };
  channels: ChannelRegistry;
  staffChatId?: string;
  scheduleBinding?: (row: OutboxRow) => Promise<string | null>;
  ownsHandoff?: (row: OutboxRow) => Promise<boolean>;
  /**
   * True when the budget slice that pays for this agent's proactive sends is exhausted. Built by
   * the composition root over the `BudgetStore`, which knows the slice mapping.
   */
  budgetExhausted?: (input: { agent: string; channel: ChannelKind }) => Promise<boolean>;
  privacy: {
    dataClass: "synthetic" | "real";
    whatsappMode: "test" | "production";
    allowTrainingProviders: boolean;
  };
  /** Recheck verified recipient, consent and agent-specific eligibility on proactive sends. */
  proactiveEligibility?: DispatchGuard;
  /** Additional guards applied to every send before checking the final switch. */
  extra?: readonly DispatchGuard[];
}

/**
 * Dispatch guards, rechecked immediately before every send inside the claimed attempt
 * (RND 6.3). The first failing guard wins; its reason is persisted on the `cancelled` row.
 *
 * Privacy and conversation guards also run before the agent step, so a turn for an opted-out or
 * taken-over conversation does not spend model quota.
 */
export function createDispatchGuards(deps: DispatchGuardDeps) {
  const suppression: DispatchGuard = async (row) =>
    (await deps.suppressions.isSuppressed(row.channel, row.chatId)) ? "suppressed" : null;

  const humanControl: DispatchGuard = async (row) => {
    // A draft may omit its conversation id. Always guard the actual recipient.
    const id = conversationIdFor(row.channel, row.chatId);
    if (row.conversationId !== null && row.conversationId !== id) return "conversation_mismatch";
    // Only the exact notice that committed this takeover may leave in human mode.
    if (row.purpose === "support:handoff")
      return row.conversationId === id && (await deps.ownsHandoff?.(row)) ? null : "human_control";
    return (await deps.conversations.getMode(id)) === "agent" ? null : "human_control";
  };

  const outbound: DispatchGuard = async (row) =>
    (await deps.flags.outboundEnabled(parsePurpose(row.purpose).agent))
      ? null
      : "outbound_disabled";

  const serviceWindow: DispatchGuard = async (row) => {
    const channel = deps.channels[row.channel];
    if (!channel?.capabilities.serviceWindow) return null;
    const window = await channel.serviceWindow(row.chatId);
    return window.open ? null : "outside_service_window";
  };

  // A direct reply has already spent its model call, so only proactive sends (retention,
  // follow-ups) are stopped by an exhausted budget slice.
  const proactive: DispatchGuard = async (row) => {
    const { agent, kind } = parsePurpose(row.purpose);
    if (!row.purpose.includes(":") || !agent || !kind) return "invalid_purpose";
    if (kind === "reply" || row.purpose === "support:handoff") return null;
    // A binding can be removed, reassigned or become ambiguous while the reply is pending.
    if (row.purpose.startsWith("support:schedule:")) {
      const studentId = await deps.scheduleBinding?.(row);
      return studentId && row.purpose === `support:schedule:${studentId}`
        ? null
        : "binding_changed";
    }
    // Staff alerts go to the configured staff chat, never to a customer: no outreach budget,
    // consent or eligibility applies. Every other guard (kill switch included) still does.
    if (row.purpose === STAFF_ALERT_PURPOSE)
      return row.channel === "telegram" &&
        row.chatId === deps.staffChatId &&
        row.key.startsWith("staff:")
        ? null
        : "invalid_staff_recipient";
    if (!deps.budgetExhausted) return "budget_unavailable";
    if (await deps.budgetExhausted({ agent, channel: row.channel })) return "budget_exhausted";
    // A staff approval cannot substitute for a current eligibility decision (RND 6.3).
    if (!deps.proactiveEligibility) return "eligibility_unverified";
    return deps.proactiveEligibility(row);
  };

  const trainingPolicy: DispatchGuard = async () => {
    const { privacy } = deps;
    const restricted = privacy.dataClass === "real" || privacy.whatsappMode === "production";
    return restricted && privacy.allowTrainingProviders ? "training_policy" : null;
  };

  const all: readonly DispatchGuard[] = [
    trainingPolicy,
    suppression,
    humanControl,
    serviceWindow,
    proactive,
    ...(deps.extra ?? []),
    outbound,
  ];

  const run = async (guards: readonly DispatchGuard[], row: OutboxRow): Promise<GuardDecision> => {
    for (const guard of guards) {
      const reason = await guard(row);
      if (reason !== null) return { ok: false, reason };
    }
    return { ok: true };
  };

  return {
    check: (row: OutboxRow) => run(all, row),
    checkBeforeAgent: (row: {
      channel: ChannelKind;
      chatId: string;
      conversationId?: string | null;
    }) =>
      run([trainingPolicy, suppression, humanControl], {
        ...row,
        conversationId: row.conversationId ?? null,
        purpose: "support:reply",
      } as OutboxRow),
  };
}

export type DispatchGuards = ReturnType<typeof createDispatchGuards>;
