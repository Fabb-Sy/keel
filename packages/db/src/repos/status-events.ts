import type { InboundStatus } from "@keel/core";
import type { Queryable } from "./queryable.js";

/**
 * Forward-only delivery order. A receipt never moves an outbox row backwards, so a late `sent`
 * cannot overwrite `read`. `failed` ranks below `delivered` and `read`: a delivery receipt is
 * stronger evidence than a failure report that arrived out of order.
 */
export const DELIVERY_RANK = { sent: 1, failed: 2, delivered: 3, read: 4 } as const;

export type RecordStatusResult =
  { status: "inserted"; outboxRowsAdvanced: number } | { status: "duplicate" };

export interface StatusEventsRepo {
  /**
   * Stores a provider receipt (unique on `channel, provider_message_id, status, occurred_at`) and
   * advances the matching outbox row's `delivery_status` forward only. It never starts chat work
   * and never changes the outbox `state`; the reconciler reads receipts as evidence.
   */
  record(event: InboundStatus): Promise<RecordStatusResult>;
}

export function createStatusEventsRepo(deps: { sql: Queryable }): StatusEventsRepo {
  const { sql } = deps;
  return {
    async record(event) {
      const inserted = await sql<{ id: string }[]>`
        insert into app.status_events
          (channel, provider_message_id, status, occurred_at, outbox_key, payload)
        values
          (${event.channel}, ${event.providerMessageId}, ${event.status}, ${event.occurredAt.toISOString()}::timestamptz,
           ${event.outboxKey ?? null},
           ${JSON.stringify({ accountId: event.accountId })}::jsonb)
        on conflict (channel, provider_message_id, status, occurred_at) do nothing
        returning id`;
      if (inserted.length === 0) {
        return { status: "duplicate" };
      }

      const newRank = DELIVERY_RANK[event.status];
      const match = event.outboxKey
        ? sql`key = ${event.outboxKey} and (provider_message_id is null or provider_message_id = ${event.providerMessageId})`
        : sql`provider_message_id = ${event.providerMessageId}`;
      const advanced = await sql`
        update app.outbox_messages
        set delivery_status = ${event.status},
            provider_message_id = coalesce(provider_message_id, ${event.providerMessageId})
        where channel = ${event.channel} and account_id in (${event.accountId}, 'default') and ${match}
          and ${newRank}::int > case delivery_status
            when 'sent' then 1 when 'failed' then 2 when 'delivered' then 3 when 'read' then 4
            else 0 end`;
      return { status: "inserted", outboxRowsAdvanced: advanced.count };
    },
  };
}
