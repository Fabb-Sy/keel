import type { ChannelKind } from "@keel/core";
import type { Queryable } from "@keel/db/repos";
import type { TurnContext } from "./ports.js";

/** Outbox business key of the reply to an inbox event (RND 6.2). */
export const replyKey = (inboxEventId: string) => `reply:${inboxEventId}`;

const HISTORY_LIMIT = 10;

interface InboxRaw {
  id: string;
  channel: ChannelKind;
  accountId: string;
  chatId: string;
  conversationId: string;
  senderId: string;
  body: string | null;
  dispatchState: string;
  receivedAt: Date | string;
}

const iso = (value: Date | string) =>
  (value instanceof Date ? value : new Date(value)).toISOString();

/**
 * Per-conversation cursor (QA #27/#28): a chat workflow answers the **oldest unanswered**
 * dispatched inbox row of its conversation, not necessarily the one that enqueued it. An inbox row
 * is answered once an outbox row with its reply key exists (sent, pending or a `cancelled`
 * "not sent" marker). With partition concurrency 1, replies therefore follow inbox order whatever
 * order DBOS dequeues in, and N workflows answer N messages.
 */
export function createTurnLoader(deps: { sql: Queryable }) {
  const { sql } = deps;

  async function nextUnanswered(conversationId: string): Promise<TurnContext | null> {
    const [row] = await sql<InboxRaw[]>`
      select i.id, i.channel, i.account_id as "accountId", i.chat_id as "chatId",
             i.conversation_id as "conversationId", i.sender_id as "senderId", i.body,
             i.dispatch_state as "dispatchState", i.received_at as "receivedAt"
      from app.inbox_events i
      where i.conversation_id = ${conversationId}
        and i.dispatch_state = 'dispatched'
        and i.payload->>'kind' is distinct from 'approval'
        and not exists (
          select 1 from app.outbox_messages o where o.key = 'reply:' || i.id::text
        )
      order by i.received_at, i.id
      limit 1`;
    if (!row) return null;

    const history = await sql<{ role: "user" | "assistant"; text: string; at: Date | string }[]>`
      select role, text, at from (
        select 'user' as role, body as text, received_at as at
        from app.inbox_events
        where conversation_id = ${conversationId} and body is not null
          and payload->>'kind' is distinct from 'approval'
          and (received_at, id) < ((select received_at from app.inbox_events where id = ${row.id}), ${row.id}::uuid)
        union all
        select 'assistant' as role, body as text, coalesce(sent_at, created_at) as at
        from app.outbox_messages
        where conversation_id = ${conversationId} and state = 'sent'
          and coalesce(sent_at, created_at) < (select received_at from app.inbox_events where id = ${row.id})
        order by at desc
        limit ${HISTORY_LIMIT}
      ) recent order by at`;

    return {
      workflowKey: "",
      inboxEventId: row.id,
      channel: row.channel,
      accountId: row.accountId,
      chatId: row.chatId,
      conversationId: row.conversationId,
      senderId: row.senderId,
      text: row.body ?? "",
      receivedAt: iso(row.receivedAt),
      dispatchState: row.dispatchState,
      history: history.map((item) => ({ role: item.role, text: item.text, at: iso(item.at) })),
    };
  }

  return { nextUnanswered };
}

export type TurnLoader = ReturnType<typeof createTurnLoader>;
