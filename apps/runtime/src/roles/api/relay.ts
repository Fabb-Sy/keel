import {
  type ClearDrainResult,
  clearDrainIfNoHeldRows,
  createInboxRepo,
  createRuntimeFlagsRepo,
  type TransactionalSql,
} from "@keel/db/repos";
import { enqueueForInboxRow, guardState, lockConversation } from "./intake.js";

/** Serialises relays across processes and calls; each row transaction takes it. */
const RELAY_LOCK_KEY = "keel:relay";
/** How many times the relay retries clearing the flag while intake keeps adding held rows. */
const DEFAULT_MAX_CLEAR_ROUNDS = 10;

export interface RelayDeps {
  sql: TransactionalSql;
  release: string;
  /**
   * Clear the drain flag once no held rows remain (`POST /admin/undrain`). Without it the relay
   * only enqueues rows and never touches the flag.
   */
  clearDrain: boolean;
  maxClearRounds?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface RelayResult {
  enqueued: number;
  skippedSuppressed: number;
  skippedHuman: number;
  /** Undefined when `clearDrain` was false. */
  drain?: ClearDrainResult;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Releases `held_for_drain` inbox rows (RND 6.5 step 8 with QA #26, #27 and #29).
 *
 * The worker's oldest-unanswered cursor breaks DBOS millisecond ties. Commit in inbox order
 * under a relay lock and take the same conversation lock as live intake before checking guards.
 * A later drain command supersedes this run, even if it sets the same boolean and release.
 * Only run explicitly after the health gate, never at startup.
 */
export async function runRelay(deps: RelayDeps): Promise<RelayResult> {
  const sleep = deps.sleep ?? defaultSleep;
  const result: RelayResult = { enqueued: 0, skippedSuppressed: 0, skippedHuman: 0 };
  const initial = await deps.sql.begin("isolation level read committed", (tx) =>
    createRuntimeFlagsRepo({ sql: tx }).lockDrain(),
  );
  const rounds = deps.maxClearRounds ?? DEFAULT_MAX_CLEAR_ROUNDS;
  for (let round = 0; round < rounds; round += 1) {
    for (;;) {
      const outcome = await deps.sql.begin("isolation level read committed", async (tx) => {
        await tx`select pg_advisory_xact_lock(hashtext(${RELAY_LOCK_KEY}))`;
        const flag = await createRuntimeFlagsRepo({ sql: tx }).lockDrain();
        if (flag.version !== initial.version) return "drain_changed" as const;

        const inbox = createInboxRepo({ sql: tx });
        const row = await inbox.lockNextHeld();
        if (!row) return undefined;
        await lockConversation(tx, row.conversationId);
        const skipped = row.payload?.kind === "approval" ? null : await guardState(tx, row);
        if (!skipped) await enqueueForInboxRow(tx, row, deps.release);
        const state = skipped ?? "dispatched";
        await inbox.setDispatchState(row.id, state);
        return state;
      });
      if (!outcome) break;
      if (outcome === "drain_changed") {
        if (deps.clearDrain) result.drain = { cleared: false, reason: "drain_changed" };
        return result;
      }
      if (outcome === "skipped_suppressed") result.skippedSuppressed += 1;
      else if (outcome === "skipped_human") result.skippedHuman += 1;
      else result.enqueued += 1;
    }
    if (!deps.clearDrain) return result;
    const drain = await clearDrainIfNoHeldRows(deps.sql, deps.release, initial.version);
    result.drain = drain;
    if (drain.cleared || drain.reason === "drain_changed") return result;
    if (round + 1 < rounds) await sleep(10);
  }
  return result;
}
