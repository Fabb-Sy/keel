import { type Clock, OutboxKey } from "@keel/core";
import type { PgOutboxRepo, Queryable } from "@keel/db/repos";
import type { ChannelRegistry, StaffNotifier } from "./ports.js";

/** RND 6.2 step 4: rows stuck in `sending` longer than this become `unknown`. */
export const SENDING_TIMEOUT_MS = 2 * 60_000;
/** How long an `unknown` row on a channel with delivery evidence waits for it before staff. */
export const UNKNOWN_EVIDENCE_WINDOW_MS = 30 * 60_000;
/** Deadline of the staff review row; the sweeper reminds staff when it passes. */
export const UNKNOWN_REVIEW_DEADLINE_MS = 24 * 60 * 60_000;
export const UNKNOWN_REVIEW_KIND = "unknown_send_review";
export const unknownReviewKey = (outboxKey: string) => `unknown-send:${outboxKey}`;

export type ReconcileReport =
  | { skipped: "draining" }
  | {
      skipped?: undefined;
      staleToUnknown: number;
      resolvedSent: number;
      resolvedFailed: number;
      escalated: number;
    };

export interface ReconcilerDeps {
  sql: Queryable;
  outbox: PgOutboxRepo;
  notifier: StaffNotifier;
  channels: ChannelRegistry;
  flags: { isDraining(): Promise<boolean> };
  clock: Clock;
  sendingTimeoutMs?: number;
  evidenceWindowMs?: number;
  batchSize?: number;
}

/**
 * Outbox reconciler (RND 6.2 step 4), run by a DBOS cron every 5 minutes:
 * 1. `sending` rows older than the timeout become `unknown` (the attempt died mid-send);
 * 2. `unknown` rows are matched against provider receipts in `app.status_events` by outbox key
 *    (WhatsApp `biz_opaque_callback_data`) or provider message id;
 * 3. what stays unresolved goes to staff: at once on channels without correlation evidence
 *    (Telegram), otherwise after the evidence window. One staff review row per outbox key keeps
 *    the alert from repeating every tick.
 * `unknown` is never resent automatically. Nothing happens while the deploy drain is on.
 */
export function createReconciler(deps: ReconcilerDeps) {
  const { sql } = deps;
  const timeoutMs = deps.sendingTimeoutMs ?? SENDING_TIMEOUT_MS;
  const windowMs = deps.evidenceWindowMs ?? UNKNOWN_EVIDENCE_WINDOW_MS;
  const batch = deps.batchSize ?? 100;

  async function resolveFromStatusEvents() {
    return sql<{ key: string; state: "sent" | "failed" }[]>`
      with evidence as (
        select distinct on (o.key) o.key, s.status, s.provider_message_id
        from app.outbox_messages o
        join app.status_events s
          on s.channel = o.channel and o.channel = 'whatsapp'
          and (o.account_id = 'default' or s.payload->>'accountId' = o.account_id)
          and (s.outbox_key is null or s.outbox_key = o.key)
          and (o.provider_message_id is null or o.provider_message_id = s.provider_message_id)
          and (s.outbox_key = o.key or o.provider_message_id = s.provider_message_id)
        where o.state = 'unknown'
        order by o.key,
          case s.status when 'read' then 4 when 'delivered' then 3 when 'failed' then 2 else 1 end desc,
          s.occurred_at desc, s.id
      )
      update app.outbox_messages o
      set state = case when e.status = 'failed' then 'failed' else 'sent' end,
          provider_message_id = coalesce(o.provider_message_id, e.provider_message_id),
          delivery_status = e.status,
          sent_at = case when e.status <> 'failed' then coalesce(o.sent_at, now()) else o.sent_at end,
          reason = 'reconciled:status_event:' || e.status,
          updated_at = now()
      from evidence e
      where o.key = e.key and o.state = 'unknown'
      returning o.key, o.state`;
  }

  async function unescalatedUnknown(now: Date) {
    const cutoff = new Date(now.getTime() - windowMs).toISOString();
    // Filter before LIMIT so a full batch waiting on receipts cannot starve Telegram.
    return sql<{ key: string; channel: string; chatId: string }[]>`
      select o.key, o.channel, o.chat_id as "chatId"
      from app.outbox_messages o
      where o.state = 'unknown'
        and (o.channel <> 'whatsapp' or o.updated_at <= ${cutoff}::timestamptz)
        and not exists (
          select 1 from app.pending_actions p where p.business_key = 'unknown-send:' || o.key
        )
      order by o.updated_at, o.key
      limit ${batch}`;
  }

  async function runOnce(): Promise<ReconcileReport> {
    if (await deps.flags.isDraining()) return { skipped: "draining" };
    const now = deps.clock.now();

    const stale = await deps.outbox.markStaleSendingUnknown(
      new Date(now.getTime() - timeoutMs),
      "sending_timeout",
    );
    const resolved = await resolveFromStatusEvents();

    let escalated = 0;
    let webSent = 0;
    for (const row of await unescalatedUnknown(now)) {
      if (row.channel === "web") {
        const match = deps.channels.web
          ?.getHistory?.(row.chatId)
          .find((item) => item.outboxKey === row.key);
        if (match) {
          if (
            await deps.outbox.resolveUnknown(OutboxKey(row.key), {
              state: "sent",
              providerMessageId: match.id,
              deliveryStatus: "sent",
              reason: "reconciled:web_history",
            })
          )
            webSent++;
          continue;
        }
      }
      // Lock and recheck the state in the same statement that creates the
      // durable review. Only the winner of the unique insert may alert.
      const deadline = new Date(now.getTime() + UNKNOWN_REVIEW_DEADLINE_MS).toISOString();
      const created = await sql`
        insert into app.pending_actions (business_key, kind, subject_ref, deadline_at, payload)
        select ${unknownReviewKey(row.key)}, ${UNKNOWN_REVIEW_KIND}, o.key, ${deadline}::timestamptz,
               jsonb_build_object('outboxKey', o.key, 'channel', o.channel)
        from app.outbox_messages o where o.key = ${row.key} and o.state = 'unknown'
        for update of o
        on conflict (business_key) do nothing returning id`;
      if (created.length === 0) continue;
      escalated += 1;
      await deps.notifier.notify({
        kind: "unknown_send",
        ref: row.key,
        summary: "a reply may or may not have been delivered; check the chat and resolve it",
      });
    }

    return {
      staleToUnknown: stale.length,
      resolvedSent: webSent + resolved.filter((row) => row.state === "sent").length,
      resolvedFailed: resolved.filter((row) => row.state === "failed").length,
      escalated,
    };
  }

  return { runOnce };
}

export type Reconciler = ReturnType<typeof createReconciler>;
