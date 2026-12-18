import type { ChannelKind, OutboxKey, ProviderMessageId } from "../ids.js";

export type OutboxState = "pending" | "sending" | "sent" | "failed" | "cancelled" | "unknown";

export interface OutboxMessage {
  key: OutboxKey;
  channel: ChannelKind;
  chatId: string;
  state: OutboxState;
  attemptId: string | null;
}

/**
 * Outbox claim protocol. `claim` must commit before any network I/O. An ambiguous provider
 * outcome becomes `unknown` and is never resent automatically.
 */
export interface OutboxRepo {
  /** Inserts a `pending` row; returns `exists` if the business key is already present. */
  enqueue(input: {
    key: OutboxKey;
    channel: ChannelKind;
    chatId: string;
    body: string;
  }): Promise<"created" | "exists">;
  /** `pending -> sending` with a fresh attempt id. Returns `null` when nothing was claimed. */
  claim(key: OutboxKey, attemptId: string): Promise<OutboxMessage | null>;
  /** `sending -> pending` for a failure known to have happened before the request left. */
  release(key: OutboxKey, attemptId: string): Promise<boolean>;
  markSent(key: OutboxKey, attemptId: string, providerMessageId: ProviderMessageId): Promise<void>;
  markFailed(key: OutboxKey, attemptId: string, reason: string): Promise<void>;
  markCancelled(key: OutboxKey, attemptId: string, reason: string): Promise<void>;
  markUnknown(key: OutboxKey, attemptId: string, reason: string): Promise<void>;
}
