import type { ChannelKind, EventKey, OutboxKey, ProviderMessageId } from "../ids.js";
import type { Result } from "../result.js";

/** A raw inbound HTTP delivery, before signature verification. */
export interface RawInbound {
  headers: Readonly<Record<string, string | undefined>>;
  /** The exact bytes received; signatures are computed over these. */
  body: Uint8Array;
}

export interface InboundMessage {
  type: "message";
  channel: ChannelKind;
  accountId: string;
  chatId: string;
  eventKey: EventKey;
  providerMessageId: ProviderMessageId;
  senderId: string;
  text: string;
  receivedAt: Date;
}

export interface InboundStatus {
  type: "status";
  channel: ChannelKind;
  accountId: string;
  providerMessageId: ProviderMessageId;
  status: "sent" | "delivered" | "read" | "failed";
  /** Correlation key echoed by the provider (WhatsApp `biz_opaque_callback_data`). */
  outboxKey?: OutboxKey;
  occurredAt: Date;
}

export type InboundEvent = InboundMessage | InboundStatus;

export type ChannelVerifyError =
  | { kind: "bad_signature" }
  | { kind: "malformed"; detail: string }
  | { kind: "unsupported"; detail: string };

export interface OutboundText {
  chatId: string;
  text: string;
  /** Business key of the outbox row; sent as the provider correlation field when supported. */
  outboxKey: OutboxKey;
}

export type ChannelSendError =
  | { kind: "rejected"; detail: string }
  | { kind: "outside_service_window" }
  | { kind: "recipient_unavailable" };

export interface ChannelCapabilities {
  /** Provider echoes a correlation key on status callbacks. */
  correlationKey: boolean;
  deliveryReceipts: boolean;
  /** Free-form replies are allowed only inside a service window (WhatsApp 24 h). */
  serviceWindow: boolean;
  templates: boolean;
}

/**
 * A messaging channel (web chat, Telegram, WhatsApp). Adapters throw `RetryableError` only for
 * failures known to have happened before the request left; anything ambiguous must surface so the
 * caller can mark the outbox row `unknown`.
 */
export interface ChannelPort {
  readonly kind: ChannelKind;
  readonly capabilities: ChannelCapabilities;
  /** Verifies the signature on the raw body, then parses it into zero or more events. */
  verifyAndParse(raw: RawInbound): Promise<Result<InboundEvent[], ChannelVerifyError>>;
  send(
    message: OutboundText,
  ): Promise<Result<{ providerMessageId: ProviderMessageId }, ChannelSendError>>;
  /** When the free-form reply window for a chat closes, or `null` if no window applies. */
  serviceWindow(chatId: string): Promise<{ open: boolean; closesAt: Date | null }>;
}
