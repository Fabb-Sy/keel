import type { WebChatChannel } from "@keel/channels";
import type { ChannelKind, ChannelPort, StudentId } from "@keel/core";

/** Everything an agent needs for one chat turn. Plain JSON, so DBOS can checkpoint it. */
export interface TurnContext {
  workflowKey: string;
  inboxEventId: string;
  channel: ChannelKind;
  accountId: string;
  chatId: string;
  conversationId: string;
  senderId: string;
  text: string;
  receivedAt: string;
  dispatchState: string;
  /** Recent turns of the conversation, oldest first, excluding this message. */
  history: { role: "user" | "assistant"; text: string; at: string }[];
}

/**
 * What the agent decided. `reply` and `handoff` with text create one outbox message; `none`
 * ends the turn without sending (for example a duplicate or an ignored event). A `handoff` also
 * alerts staff and puts the conversation under human control before sending the notice.
 */
export type AgentTurnOutcome =
  | { kind: "reply"; agent: string; text: string; scheduleFor?: StudentId }
  | {
      kind: "handoff";
      agent: string;
      reason: string;
      text?: string;
      /** Staff routing code from the handoff SOP (for example `ESC-REFUND`). */
      escalation?: string;
    }
  | { kind: "none"; agent: string; reason: string };

/**
 * The agent step. Real agents are built in `packages/agents`; the worker only needs this port.
 * Implementations must be idempotent (the step may retry), honour `signal` (QA #38), return
 * business outcomes as data, and throw `RetryableError` for transient failures.
 */
export interface AgentRunner {
  run(input: { turn: TurnContext; signal: AbortSignal }): Promise<AgentTurnOutcome>;
}

/** Staff alerts (handoffs, `unknown` sends, dead letters). */
export interface StaffNotifier {
  notify(input: {
    kind: "handoff" | "unknown_send" | "send_failed" | "pending_expired";
    /** Stable reference: outbox key, pending action id, workflow id. Never message bodies. */
    ref: string;
    summary: string;
  }): Promise<void>;
}

export type ChannelRegistry = Partial<Record<ChannelKind, ChannelPort>> & {
  web?: ChannelPort & Partial<Pick<WebChatChannel, "getHistory">>;
};

/**
 * Fixed-text agent. The composition root uses it only when no LLM provider is configured, so a
 * local stack without keys still answers through the full outbox path.
 */
export function createCannedAgentRunner(
  text = "Terima kasih, pesan kamu sudah kami terima. Tim Demo Academy akan segera membantu.",
  agent = "support",
): AgentRunner {
  return {
    async run() {
      return { kind: "reply", agent, text };
    },
  };
}

/** Only opaque app IDs may cross the log and staff-channel boundaries. */
export const isStaffReference = (ref: string) =>
  /^(?:reply:)?[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(ref);

/** Logs staff alerts. Used alone when no Telegram staff chat is configured. */
export function createLogNotifier(logger: {
  warn(obj: Record<string, unknown>, msg: string): void;
}): StaffNotifier {
  return {
    async notify(input) {
      logger.warn(
        { alert: input.kind, ...(isStaffReference(input.ref) ? { ref: input.ref } : {}) },
        "staff alert",
      );
    },
  };
}
