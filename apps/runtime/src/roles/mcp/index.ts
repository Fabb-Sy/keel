import type { RoleContext, RoleHandle } from "../types.js";

/** MCP role stub. The company brain and scoped student tools arrive in M1. */
export async function startMcpRole(ctx: RoleContext): Promise<RoleHandle> {
  const logger = ctx.logger.child({ role: "mcp" });
  logger.info("mcp role started (stub: no tools registered yet)");
  return {
    name: "mcp",
    stop: async () => {
      logger.info("mcp role stopped");
    },
  };
}
