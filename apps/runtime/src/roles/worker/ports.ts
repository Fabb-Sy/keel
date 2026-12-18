import type { WebChatChannel } from "@keel/channels";
import type { ChannelKind, ChannelPort } from "@keel/core";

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
 * ends the turn without sending (for example a duplicate or an ignored event).
 */
export type AgentTurnOutcome =
  | { kind: "reply"; agent: string; text: string }
  | { kind: "handoff"; agent: string; reason: string; text?: string }
  | { kind: "none"; agent: string; reason: string };

/**
 * The agent step. Real agents are built in `packages/agents`; the worker only needs this port.
 * Implementations must be idempotent (the step may retry), honour `signal` (QA #38), return
 * business outcomes as data, and throw `RetryableError` for transient failures.
 */
export interface AgentRunner {
  run(input: { turn: TurnContext; signal: AbortSignal }): Promise<AgentTurnOutcome>;
}

/** Staff alerts (handoffs, `unknown` sends, dead letters). Telegram staff chat later. */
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

/** Placeholder agent: answers with a fixed text. Replaced by `packages/agents` runners. */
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

/** Logs staff alerts until the Telegram staff channel is wired in. */
export function createLogNotifier(logger: {
  warn(obj: Record<string, unknown>, msg: string): void;
}): StaffNotifier {
  return {
    async notify(input) {
      logger.warn({ alert: input.kind, ref: input.ref }, "staff alert");
    },
  };
}
