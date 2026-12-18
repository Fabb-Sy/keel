import {
  type ChannelKind,
  OutboxKey,
  type OutboxMessage,
  type OutboxRepo,
  type OutboxState,
  type ProviderMessageId,
} from "@keel/core";
import { and, asc, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import type { Database } from "../client.js";
import { outboxMessages, pendingActions } from "../schema/app.js";

/** Full outbox row as the worker needs it (body included, for the provider call). */
export interface OutboxRow extends OutboxMessage {
  accountId: string;
  conversationId: string | null;
  body: string;
  /** `<agent>:<kind>`, for example `support:reply` or `retention:checkin`. */
  purpose: string;
  providerMessageId: string | null;
  deliveryStatus: string | null;
  reason: string | null;
  claimedAt: Date | null;
  sentAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface OutboxEnqueueInput {
  key: OutboxKey;
  channel: ChannelKind;
  chatId: string;
  body: string;
  /** One account per channel per deployment (RND 6.1); defaults to `default`. */
  accountId?: string;
  conversationId?: string | null;
  /** `<agent>:<kind>`; defaults to `support:reply`. */
  purpose?: string;
}

/**
 * Postgres implementation of the outbox claim protocol (RND 6.2, QA #36):
 * - every statement autocommits, so `claim` is committed before the caller does any network I/O;
 * - `release` and every terminal write are conditional on the attempt id, so a stale attempt can
 *   never overwrite a newer state;
 * - `unknown` is never moved back to `pending` here: only evidence or staff resolve it.
 *
 * It implements the core `OutboxRepo` port, except that terminal writes report whether they
 * applied (`false` means another attempt or the reconciler moved the row first).
 */
export interface PgOutboxRepo extends Omit<OutboxRepo, TerminalWrite> {
  enqueue(input: OutboxEnqueueInput): Promise<"created" | "exists">;
  /**
   * Records that a turn was handled without sending (handoff without text, skipped by a guard
   * before the agent ran): a `cancelled` row with an empty body. It marks the inbox event as
   * answered for the per-conversation cursor and is never claimed or reconciled.
   */
  recordNotSent(
    input: Omit<OutboxEnqueueInput, "body">,
    reason: string,
  ): Promise<"created" | "exists">;
  get(key: OutboxKey): Promise<OutboxRow | null>;
  claim(key: OutboxKey, attemptId: string, retryId?: string): Promise<OutboxRow | null>;
  /** Atomically release and fence the pending row until the sweep resumes this retry. */
  defer(key: OutboxKey, attemptId: string, delayMs: number, remaining: number): Promise<boolean>;
  release(key: OutboxKey, attemptId: string): Promise<boolean>;
  markSent(
    key: OutboxKey,
    attemptId: string,
    providerMessageId: ProviderMessageId,
  ): Promise<boolean>;
  markFailed(key: OutboxKey, attemptId: string, reason: string): Promise<boolean>;
  markCancelled(key: OutboxKey, attemptId: string, reason: string): Promise<boolean>;
  markUnknown(key: OutboxKey, attemptId: string, reason: string): Promise<boolean>;
  /** `pending -> failed` after the step ran out of pre-send retries (nothing was sent). */
  failPending(key: OutboxKey, reason: string, retryId?: string): Promise<boolean>;
  /** Reconciler: `sending` rows claimed before `claimedBefore` become `unknown`. */
  markStaleSendingUnknown(claimedBefore: Date, reason: string): Promise<OutboxKey[]>;
  listByState(state: OutboxState, limit: number): Promise<OutboxRow[]>;
  /** Resolves an `unknown` row from provider evidence. Conditional on the row still being `unknown`. */
  resolveUnknown(
    key: OutboxKey,
    resolution:
      | { state: "sent"; providerMessageId: string | null; deliveryStatus: string; reason: string }
      | { state: "failed"; reason: string },
  ): Promise<boolean>;
}

type TerminalWrite = "markSent" | "markFailed" | "markCancelled" | "markUnknown";

const TERMINAL_FROM: OutboxState[] = ["sending", "unknown"];

function toRow(row: typeof outboxMessages.$inferSelect): OutboxRow {
  return {
    key: OutboxKey(row.key),
    channel: row.channel as ChannelKind,
    accountId: row.accountId,
    chatId: row.chatId,
    conversationId: row.conversationId,
    body: row.body,
    purpose: row.purpose,
    state: row.state as OutboxState,
    attemptId: row.attemptId,
    providerMessageId: row.providerMessageId,
    deliveryStatus: row.deliveryStatus,
    reason: row.reason,
    claimedAt: row.claimedAt,
    sentAt: row.sentAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function createOutboxRepo(deps: { db: Database }): PgOutboxRepo {
  const { db } = deps;
  const pending = (key: OutboxKey, retryId?: string) =>
    and(
      eq(outboxMessages.key, key),
      eq(outboxMessages.state, "pending"),
      retryId ? eq(outboxMessages.reason, `deferred:${retryId}`) : isNull(outboxMessages.reason),
    );
  const terminal = async (
    key: OutboxKey,
    attemptId: string,
    set: Partial<typeof outboxMessages.$inferInsert>,
  ): Promise<boolean> => {
    const rows = await db
      .update(outboxMessages)
      .set({ ...set, updatedAt: new Date() })
      .where(
        and(
          eq(outboxMessages.key, key),
          eq(outboxMessages.attemptId, attemptId),
          inArray(outboxMessages.state, TERMINAL_FROM),
        ),
      )
      .returning({ key: outboxMessages.key });
    return rows.length === 1;
  };

  return {
    async enqueue(input) {
      const rows = await db
        .insert(outboxMessages)
        .values({
          key: input.key,
          channel: input.channel,
          accountId: input.accountId ?? "default",
          chatId: input.chatId,
          conversationId: input.conversationId ?? null,
          body: input.body,
          purpose: input.purpose ?? "support:reply",
          state: "pending",
        })
        .onConflictDoNothing({ target: outboxMessages.key })
        .returning({ key: outboxMessages.key });
      return rows.length === 1 ? "created" : "exists";
    },

    async recordNotSent(input, reason) {
      const rows = await db
        .insert(outboxMessages)
        .values({
          key: input.key,
          channel: input.channel,
          accountId: input.accountId ?? "default",
          chatId: input.chatId,
          conversationId: input.conversationId ?? null,
          body: "",
          purpose: input.purpose ?? "support:reply",
          state: "cancelled",
          reason,
        })
        .onConflictDoNothing({ target: outboxMessages.key })
        .returning({ key: outboxMessages.key });
      return rows.length === 1 ? "created" : "exists";
    },

    async get(key) {
      const [row] = await db.select().from(outboxMessages).where(eq(outboxMessages.key, key));
      return row ? toRow(row) : null;
    },

    async claim(key, attemptId, retryId) {
      const [row] = await db
        .update(outboxMessages)
        .set({ state: "sending", attemptId, claimedAt: sql`now()`, updatedAt: new Date() })
        .where(pending(key, retryId))
        .returning();
      return row ? toRow(row) : null;
    },

    async defer(key, attemptId, delayMs, remaining) {
      return db.transaction(async (tx) => {
        const changed = await tx
          .update(outboxMessages)
          .set({
            state: "pending",
            attemptId: null,
            claimedAt: null,
            reason: `deferred:${attemptId}`,
          })
          .where(
            and(
              eq(outboxMessages.key, key),
              eq(outboxMessages.attemptId, attemptId),
              eq(outboxMessages.state, "sending"),
            ),
          )
          .returning({ key: outboxMessages.key });
        if (!changed.length) return false;
        await tx.insert(pendingActions).values({
          id: attemptId,
          businessKey: `send-retry:${attemptId}`,
          kind: "send_retry",
          subjectRef: key,
          deadlineAt: sql`clock_timestamp() + ${delayMs}::double precision * interval '1 millisecond'`,
          payload: { remaining },
        });
        return true;
      });
    },

    async release(key, attemptId) {
      const rows = await db
        .update(outboxMessages)
        .set({ state: "pending", attemptId: null, claimedAt: null, updatedAt: new Date() })
        .where(
          and(
            eq(outboxMessages.key, key),
            eq(outboxMessages.attemptId, attemptId),
            eq(outboxMessages.state, "sending"),
          ),
        )
        .returning({ key: outboxMessages.key });
      return rows.length === 1;
    },

    markSent: (key, attemptId, providerMessageId) =>
      terminal(key, attemptId, {
        state: "sent",
        providerMessageId,
        sentAt: new Date(),
        reason: null,
      }),
    markFailed: (key, attemptId, reason) => terminal(key, attemptId, { state: "failed", reason }),
    markCancelled: (key, attemptId, reason) =>
      terminal(key, attemptId, { state: "cancelled", reason }),
    markUnknown: (key, attemptId, reason) => terminal(key, attemptId, { state: "unknown", reason }),

    async failPending(key, reason, retryId) {
      const rows = await db
        .update(outboxMessages)
        .set({ state: "failed", reason, updatedAt: new Date() })
        .where(pending(key, retryId))
        .returning({ key: outboxMessages.key });
      return rows.length === 1;
    },

    async markStaleSendingUnknown(claimedBefore, reason) {
      const rows = await db
        .update(outboxMessages)
        .set({ state: "unknown", reason, updatedAt: new Date() })
        .where(
          and(eq(outboxMessages.state, "sending"), lt(outboxMessages.claimedAt, claimedBefore)),
        )
        .returning({ key: outboxMessages.key });
      return rows.map((row) => OutboxKey(row.key));
    },

    async listByState(state, limit) {
      const rows = await db
        .select()
        .from(outboxMessages)
        .where(eq(outboxMessages.state, state))
        .orderBy(asc(outboxMessages.updatedAt))
        .limit(limit);
      return rows.map(toRow);
    },

    async resolveUnknown(key, resolution) {
      const set: Partial<typeof outboxMessages.$inferInsert> =
        resolution.state === "sent"
          ? {
              state: "sent",
              providerMessageId: resolution.providerMessageId,
              deliveryStatus: resolution.deliveryStatus,
              sentAt: new Date(),
              reason: resolution.reason,
            }
          : { state: "failed", reason: resolution.reason };
      const rows = await db
        .update(outboxMessages)
        .set({ ...set, updatedAt: new Date() })
        .where(and(eq(outboxMessages.key, key), eq(outboxMessages.state, "unknown")))
        .returning({ key: outboxMessages.key });
      return rows.length === 1;
    },
  };
}
