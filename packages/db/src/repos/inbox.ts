import {
  type ChannelKind,
  type DispatchState,
  type EventKey,
  type InboundMessage,
  InboxEventId,
  type InboxRepo,
} from "@keel/core";
import type postgres from "postgres";
import type { Queryable } from "./queryable.js";

/** Conversation id used for queue partitioning and takeover: `<channel>:<chat_id>`. */
export function conversationIdFor(channel: ChannelKind, chatId: string): string {
  return `${channel}:${chatId}`;
}

export interface NewInboxEvent {
  channel: ChannelKind;
  accountId: string;
  eventKey: EventKey;
  chatId: string;
  conversationId: string;
  providerMessageId: string;
  senderId: string;
  body: string | null;
  payload?: Record<string, unknown> | null;
  dispatchState: DispatchState;
}

export interface InboxEventRow {
  id: InboxEventId;
  channel: ChannelKind;
  accountId: string;
  eventKey: EventKey;
  chatId: string;
  conversationId: string;
  providerMessageId: string;
  senderId: string;
  body: string | null;
  payload: Record<string, unknown> | null;
  dispatchState: DispatchState;
  receivedAt: Date;
  dispatchedAt: Date | null;
}

export type InsertInboxResult = { status: "inserted"; id: InboxEventId } | { status: "duplicate" };

export interface InboxEventsRepo extends InboxRepo {
  /**
   * Inserts the event unless `(channel, account_id, event_key)` already exists. `received_at` is
   * `clock_timestamp()`, so rows inserted in one transaction (a batched webhook) keep their order.
   */
  insert(event: NewInboxEvent): Promise<InsertInboxResult>;
  getById(id: InboxEventId): Promise<InboxEventRow | undefined>;
  /** Sets the dispatch state; `dispatched` also stamps `dispatched_at`. */
  setDispatchState(id: InboxEventId, state: DispatchState): Promise<void>;
  /**
   * Locks and returns the oldest held row in inbox order (`conversation_id, received_at, id`), or
   * `undefined`. Call inside a transaction.
   */
  lockNextHeld(): Promise<InboxEventRow | undefined>;
  countHeld(): Promise<number>;
}

interface RawRow {
  id: string;
  channel: ChannelKind;
  accountId: string;
  eventKey: string;
  chatId: string;
  conversationId: string;
  providerMessageId: string;
  senderId: string;
  body: string | null;
  payload: Record<string, unknown> | null;
  dispatchState: DispatchState;
  receivedAt: Date | string;
  dispatchedAt: Date | string | null;
}

/** The shared client is wrapped by drizzle, which returns timestamps as strings. */
const toDate = (value: Date | string): Date => (value instanceof Date ? value : new Date(value));

function toRow(raw: RawRow): InboxEventRow {
  return {
    ...raw,
    id: InboxEventId(raw.id),
    eventKey: raw.eventKey as EventKey,
    receivedAt: toDate(raw.receivedAt),
    dispatchedAt: raw.dispatchedAt === null ? null : toDate(raw.dispatchedAt),
  };
}

/** Repository over `app.inbox_events` (RND 6.1). Also implements the core `InboxRepo` port. */
export function createInboxRepo(deps: { sql: Queryable }): InboxEventsRepo {
  const { sql } = deps;

  const select = (where: postgres.Fragment) => sql<RawRow[]>`
    select id, channel, account_id as "accountId", event_key as "eventKey", chat_id as "chatId",
           conversation_id as "conversationId", provider_message_id as "providerMessageId",
           sender_id as "senderId", body, payload, dispatch_state as "dispatchState",
           received_at as "receivedAt", dispatched_at as "dispatchedAt"
    from app.inbox_events ${where}`;

  async function insert(event: NewInboxEvent): Promise<InsertInboxResult> {
    const rows = await sql<{ id: string }[]>`
      insert into app.inbox_events
        (channel, account_id, event_key, chat_id, conversation_id, provider_message_id,
         sender_id, body, payload, dispatch_state, received_at)
      values
        (${event.channel}, ${event.accountId}, ${event.eventKey}, ${event.chatId},
         ${event.conversationId}, ${event.providerMessageId}, ${event.senderId}, ${event.body},
         ${event.payload == null ? null : JSON.stringify(event.payload)}::jsonb,
         ${event.dispatchState}, clock_timestamp())
      on conflict (channel, account_id, event_key) do nothing
      returning id`;
    const row = rows[0];
    return row ? { status: "inserted", id: InboxEventId(row.id) } : { status: "duplicate" };
  }

  async function setDispatchState(id: InboxEventId, state: DispatchState): Promise<void> {
    await sql`
      update app.inbox_events
      set dispatch_state = ${state},
          dispatched_at = case when ${state} = 'dispatched' then clock_timestamp() else null end
      where id = ${id}`;
  }

  return {
    insert,
    setDispatchState,

    async record(event: InboundMessage, dispatchState: DispatchState) {
      return insert({
        channel: event.channel,
        accountId: event.accountId,
        eventKey: event.eventKey,
        chatId: event.chatId,
        conversationId: conversationIdFor(event.channel, event.chatId),
        providerMessageId: event.providerMessageId,
        senderId: event.senderId,
        body: event.text,
        // A delayed delivery cannot reopen the WhatsApp service window. Keep local receipt
        // for inbox order and preserve the provider timestamp separately for the send guard.
        ...(event.channel === "whatsapp"
          ? { payload: { providerReceivedAt: event.receivedAt.toISOString() } }
          : {}),
        dispatchState,
      });
    },

    async getById(id) {
      const rows = await select(sql`where id = ${id}`);
      return rows[0] ? toRow(rows[0]) : undefined;
    },

    async lockNextHeld() {
      const rows = await select(sql`
        where dispatch_state = 'held_for_drain'
        order by conversation_id, received_at, id
        limit 1
        for update`);
      return rows[0] ? toRow(rows[0]) : undefined;
    },

    async listHeldForDrain(limit: number) {
      const rows = await sql<{ id: string; eventKey: string }[]>`
        select id, event_key as "eventKey" from app.inbox_events
        where dispatch_state = 'held_for_drain'
        order by conversation_id, received_at, id
        limit ${limit}`;
      return rows.map((row) => ({ id: InboxEventId(row.id), eventKey: row.eventKey as EventKey }));
    },

    async markDispatched(id: InboxEventId) {
      await setDispatchState(id, "dispatched");
    },

    async countHeld() {
      const [row] = await sql<{ count: number }[]>`
        select count(*)::int as count from app.inbox_events
        where dispatch_state = 'held_for_drain'`;
      return row?.count ?? 0;
    },
  };
}
