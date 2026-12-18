import { randomUUID } from "node:crypto";
import { DBOS, type StepConfig } from "@dbos-inc/dbos-sdk";
import { isAmbiguousSendError } from "@keel/channels";
import { isRetryableError, type OutboxKey, type OutboxState } from "@keel/core";
import type { PgOutboxRepo } from "@keel/db/repos";
import type { DispatchGuards } from "./guards.js";
import type { ChannelRegistry, StaffNotifier } from "./ports.js";
import {
  ClaimReleasedError,
  ClaimReleaseFailedError,
  isClaimReleaseFailed,
  isMaxRetriesError,
  shouldRetrySend,
} from "./send-errors.js";

/** Outcome of one send step. `missing` means the outbox row does not exist (a bug upstream). */
export interface SendResult {
  key: string;
  state: OutboxState | "missing";
  /** False when the attempt found the row already claimed, sent or settled and did nothing. */
  claimed: boolean;
  reason?: string;
  providerMessageId?: string;
}

/**
 * RND 6.2 step configuration: three attempts, 2 s then 4 s backoff, and no `timeoutMS` (a DBOS
 * step timeout does not stop the attempt, so a timed-out send could overlap with its retry).
 */
export const SEND_STEP_CONFIG = {
  retriesAllowed: true,
  maxAttempts: 3,
  intervalSeconds: 2,
  backoffRate: 2,
} as const satisfies StepConfig;

export interface SenderDeps {
  outbox: PgOutboxRepo;
  guards: DispatchGuards;
  channels: ChannelRegistry;
  notifier: StaffNotifier;
  logger: { warn(obj: Record<string, unknown>, msg: string): void };
}

/**
 * One attempt of the outbox claim protocol (RND 6.2 step 2, ENGINEERING 3.4):
 * a. claim with a fresh attempt id (autocommitted before any network I/O);
 * b. recheck the dispatch guards, persisting `cancelled` with a reason on failure;
 * c. call the channel with the outbox key as its correlation field;
 * d. classify: sent | failed (definite rejection) | release + `ClaimReleasedError` (known
 *    pre-send failure) | unknown (anything ambiguous, never retried).
 */
export function createSender(deps: SenderDeps) {
  const { outbox } = deps;

  async function attempt(
    key: OutboxKey,
    config: StepConfig = SEND_STEP_CONFIG,
    retryId?: string,
  ): Promise<SendResult> {
    const attemptId = randomUUID();
    const row = await outbox.claim(key, attemptId, retryId);
    if (!row) {
      const current = await outbox.get(key);
      return {
        key,
        state: current?.state ?? "missing",
        claimed: false,
        ...(current?.reason ? { reason: current.reason } : {}),
      };
    }

    const decision = await deps.guards.check(row).catch(() => {
      // No provider call has happened. Do not leave a known non-send for the reconciler.
      deps.logger.warn({ outboxKey: key }, "dispatch guard unavailable");
      return { ok: false as const, reason: "guard_unavailable" };
    });
    if (!decision.ok) {
      await outbox.markCancelled(key, attemptId, decision.reason);
      return { key, state: "cancelled", claimed: true, reason: decision.reason };
    }

    const channel = deps.channels[row.channel];
    if (!channel) {
      // Nothing left the process: a definite failure, not a retry.
      await outbox.markFailed(key, attemptId, "channel_not_configured");
      return { key, state: "failed", claimed: true, reason: "channel_not_configured" };
    }

    // A stalled guard can outlive the stale-claim window. Never initiate a
    // provider call once reconciliation or manual intervention took over.
    const owner = await outbox.get(key);
    if (owner?.state !== "sending" || owner.attemptId !== attemptId) {
      return { key, state: owner?.state ?? "missing", claimed: false };
    }

    let result: Awaited<ReturnType<typeof channel.send>>;
    try {
      result = await channel.send({ chatId: row.chatId, text: row.body, outboxKey: key });
    } catch (error) {
      if (isRetryableError(error)) {
        // Known pre-send failure: release the claim in this attempt, then let DBOS retry.
        const number = DBOS.stepStatus?.currentAttempt ?? 1;
        const remaining = (config.maxAttempts ?? SEND_STEP_CONFIG.maxAttempts) - number;
        const backoffMs =
          1000 * (config.intervalSeconds ?? 2) * (config.backoffRate ?? 2) ** (number - 1);
        const delay = error.retryAfterMs;
        let released = false;
        try {
          if (remaining > 0 && delay !== undefined && delay > backoffMs) {
            // Long provider flood waits must survive restarts without holding a worker.
            released = await outbox.defer(key, attemptId, delay, remaining);
            if (released) return { key, state: "pending", claimed: true, reason: "deferred" };
          } else {
            released = await outbox.release(key, attemptId);
          }
        } catch {
          throw new ClaimReleaseFailedError("outbox claim release failed");
        }
        if (!released) throw new ClaimReleaseFailedError("outbox claim was not held at release");
        throw new ClaimReleasedError("pre-send failure, claim released", {
          ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }),
        });
      }
      const reason = isAmbiguousSendError(error)
        ? `ambiguous:${error.reason}`
        : "ambiguous:unexpected_error";
      await settleUnknown(key, attemptId, reason);
      if (isAmbiguousSendError(error)) return { key, state: "unknown", claimed: true, reason };
      // Not an adapter classification: a bug. The row is `unknown` (it may have been sent) and
      // the error fails the workflow into the dead-letter path; `shouldRetrySend` rejects it.
      throw error;
    }

    if (result.ok) {
      const providerMessageId = result.value.providerMessageId;
      const applied = await outbox.markSent(key, attemptId, providerMessageId);
      if (!applied) {
        deps.logger.warn({ outboxKey: key }, "sent, but the outbox row had moved on");
      }
      return { key, state: "sent", claimed: true, providerMessageId };
    }

    const reason =
      result.error.kind === "rejected" ? `rejected:${result.error.detail}` : result.error.kind;
    await outbox.markFailed(key, attemptId, reason);
    return { key, state: "failed", claimed: true, reason };
  }

  async function settleUnknown(key: OutboxKey, attemptId: string, reason: string) {
    try {
      await outbox.markUnknown(key, attemptId, reason);
    } catch {
      // The row stays `sending`; the reconciler moves it to `unknown` after the timeout.
      deps.logger.warn({ outboxKey: key }, "could not mark the outbox row unknown");
    }
  }

  /**
   * Runs one send as a DBOS step with retries gated on `claimReleased` (RND 6.2 step 3). Must be
   * called from workflow code. After the last attempt the row is still `pending` (nothing was
   * sent), so it becomes `failed` with `pre_send_retries_exhausted` and staff are told.
   */
  async function send(
    key: OutboxKey,
    config: StepConfig = SEND_STEP_CONFIG,
    retryId?: string,
  ): Promise<SendResult> {
    try {
      return await DBOS.runStep(() => attempt(key, config, retryId), {
        ...config,
        name: "send",
        shouldRetry: shouldRetrySend,
      });
    } catch (error) {
      if (isMaxRetriesError(error)) {
        const reason = "pre_send_retries_exhausted";
        const current = await DBOS.runStep(
          async () => {
            if (await outbox.failPending(key, reason, retryId)) return null;
            const row = await outbox.get(key);
            // Recovery may follow a committed failure whose checkpoint was lost.
            if (row?.state === "failed" && row.reason === reason) return null;
            return row?.state ?? "missing";
          },
          { name: "sendRetriesExhausted" },
        );
        if (current) return { key, state: current, claimed: false };
        await DBOS.runStep(
          () =>
            deps.notifier.notify({
              kind: "send_failed",
              ref: key,
              summary: "a reply could not be sent after retries; please follow up",
            }),
          { name: "notifySendFailed" },
        );
        return { key, state: "failed", claimed: true, reason };
      }
      if (isClaimReleaseFailed(error)) {
        // QA #36: expected, routed by the reconciler; not a dead letter.
        return { key, state: "sending", claimed: true, reason: "claim_release_failed" };
      }
      throw error;
    }
  }

  return { attempt, send };
}

export type Sender = ReturnType<typeof createSender>;
