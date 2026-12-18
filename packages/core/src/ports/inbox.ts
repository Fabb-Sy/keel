import type { EventKey, InboxEventId } from "../ids.js";
import type { InboundMessage } from "./channel.js";

export type DispatchState =
  "dispatched" | "skipped_suppressed" | "skipped_human" | "held_for_drain";

/** Durable record of inbound events, deduplicated on `(channel, account_id, event_key)`. */
export interface InboxRepo {
  /** Inserts the event; returns `duplicate` when the same event key was already stored. */
  record(
    event: InboundMessage,
    dispatchState: DispatchState,
  ): Promise<{ status: "inserted"; id: InboxEventId } | { status: "duplicate" }>;
  /** Rows held during a deploy drain, oldest first per conversation. */
  listHeldForDrain(limit: number): Promise<{ id: InboxEventId; eventKey: EventKey }[]>;
  markDispatched(id: InboxEventId): Promise<void>;
}
