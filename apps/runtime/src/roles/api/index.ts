import { serve } from "@hono/node-server";
import type { RoleContext, RoleHandle } from "../types.js";
import { createApiApp } from "./app.js";

export { createApiApp } from "./app.js";

export async function startApiRole(ctx: RoleContext): Promise<RoleHandle> {
  const app = createApiApp({ db: ctx.db, release: ctx.config.KEEL_RELEASE, isReady: ctx.isReady });
  const logger = ctx.logger.child({ role: "api" });

  const server = await new Promise<ReturnType<typeof serve>>((resolve, reject) => {
    const instance = serve(
      { fetch: app.fetch, port: ctx.config.PORT, hostname: "0.0.0.0" },
      (info) => {
        logger.info({ port: info.port }, "api role listening");
        resolve(instance);
      },
    );
    instance.once("error", reject);
  });

  let stopped = false;
  return {
    name: "api",
    stop: async () => {
      if (stopped) return;
      stopped = true;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        // Drop idle keep-alive sockets so close() does not wait for clients.
        if ("closeIdleConnections" in server) server.closeIdleConnections();
      });
      logger.info("api role stopped");
    },
  };
}
