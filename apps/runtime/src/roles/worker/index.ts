import type { RoleContext, RoleHandle } from "../types.js";

/** Worker role stub. DBOS queues, workflows and schedules arrive in M1. */
export async function startWorkerRole(ctx: RoleContext): Promise<RoleHandle> {
  const logger = ctx.logger.child({ role: "worker" });
  logger.info("worker role started (stub: no queues registered yet)");
  return {
    name: "worker",
    stop: async () => {
      logger.info("worker role stopped");
    },
  };
}
