import type { Clock } from "@keel/core";
import type { PendingActionsRepo } from "@keel/db/repos";

export type SweepReport = { skipped: "draining" } | { skipped?: undefined; overdue: string[] };

/**
 * Deadline sweep for `app.pending_actions` (RND 6.4). Lists open rows past their deadline; the
 * cron workflow then starts one `pending:<id>:expire` workflow per row. The deterministic id and
 * the conditional `open -> expired` update make a repeated sweep harmless. Missed ticks are not
 * backfilled: the next sweep picks up every overdue row. Nothing happens while draining.
 */
export function createPendingSweeper(deps: {
  pending: PendingActionsRepo;
  flags: { isDraining(): Promise<boolean> };
  clock?: Clock;
  batchSize?: number;
}) {
  return {
    async listOverdue(): Promise<SweepReport> {
      if (await deps.flags.isDraining()) return { skipped: "draining" };
      // Production selection and expiry must use the same database clock. An early
      // no-op would otherwise consume the deterministic expiration workflow ID.
      const rows = await deps.pending.listOverdue(deps.clock?.now(), deps.batchSize ?? 100);
      return { overdue: rows.map((row) => row.id) };
    },
  };
}
