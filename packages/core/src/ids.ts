declare const brand: unique symbol;

/** A nominal type: a `string` that the compiler will not confuse with another id. */
export type Brand<T, B extends string> = T & { readonly [brand]: B };

export type ChannelKind = "web" | "telegram" | "whatsapp";

export type StudentId = Brand<string, "StudentId">;
export type GuardianId = Brand<string, "GuardianId">;
export type CourseId = Brand<string, "CourseId">;
export type SessionId = Brand<string, "SessionId">;
export type ConversationId = Brand<string, "ConversationId">;
export type InboxEventId = Brand<string, "InboxEventId">;
export type OutboxKey = Brand<string, "OutboxKey">;
/** Provider message id (WhatsApp `wamid`, Telegram `message_id`). Unique only per chat on Telegram. */
export type ProviderMessageId = Brand<string, "ProviderMessageId">;
/** Per-channel event key; see `eventKey`. */
export type EventKey = Brand<string, "EventKey">;
/** E.164 phone number, for example `+6281234567890`. Never log it; pseudonymize first. */
export type PhoneNumber = Brand<string, "PhoneNumber">;

export const StudentId = (value: string) => value as StudentId;
export const GuardianId = (value: string) => value as GuardianId;
export const CourseId = (value: string) => value as CourseId;
export const SessionId = (value: string) => value as SessionId;
export const ConversationId = (value: string) => value as ConversationId;
export const InboxEventId = (value: string) => value as InboxEventId;
export const OutboxKey = (value: string) => value as OutboxKey;
export const ProviderMessageId = (value: string) => value as ProviderMessageId;

const E164 = /^\+[1-9]\d{6,14}$/;

/** Validates an E.164 phone number. Returns `undefined` when invalid. */
export function parsePhoneNumber(value: string): PhoneNumber | undefined {
  const normalized = value.replace(/[\s()-]/g, "");
  return E164.test(normalized) ? (normalized as PhoneNumber) : undefined;
}

/**
 * Builds the inbox dedup key for an inbound event: `<chat_id>:<message_id>` (RND section 6.1).
 * Telegram message ids are unique only inside a chat, so the chat id is always part of the key.
 * Telegram button presses use `cb-<callback_query.id>` as the message id.
 */
export function eventKey(input: { chatId: string; messageId: string }): EventKey {
  for (const part of [input.chatId, input.messageId]) {
    if (part.length === 0 || part.includes(":")) {
      throw new Error(`eventKey parts must be non-empty and contain no ':' (got "${part}")`);
    }
  }
  return `${input.chatId}:${input.messageId}` as EventKey;
}

/** Deterministic chat workflow id: `<channel>:<chat_id>:<message_id>`. */
export function chatWorkflowId(channel: ChannelKind, key: EventKey): string {
  return `${channel}:${key}`;
}
