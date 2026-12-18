import type { Config, Role } from "@keel/config";
import { createDb } from "@keel/db";
import { type Logger, setupTelemetry } from "@keel/observability";
import { startApiRole } from "./roles/api/index.js";
import { startMcpRole } from "./roles/mcp/index.js";
import type { RoleContext, RoleHandle } from "./roles/types.js";
import { startWorkerRole } from "./roles/worker/index.js";

const ROLE_STARTERS: Record<Role, (ctx: RoleContext) => Promise<RoleHandle>> = {
  api: startApiRole,
  worker: startWorkerRole,
  mcp: startMcpRole,
};

export interface Runtime {
  stop(reason: string): Promise<void>;
}

/** Composition root: wires shared adapters and starts the roles listed in `KEEL_ROLES`. */
export async function startRuntime(config: Config, logger: Logger): Promise<Runtime> {
  const telemetry = setupTelemetry({
    endpoint: config.OTEL_EXPORTER_OTLP_ENDPOINT,
    serviceName: "keel",
    release: config.KEEL_RELEASE,
  });
  const db = createDb(config.DATABASE_URL, {
    applicationName: `keel-${config.KEEL_ROLES.join("+")}`,
  });

  let ready = false;
  const ctx: RoleContext = { config, logger, db, isReady: () => ready };
  const handles: RoleHandle[] = [];

  const stopAll = async () => {
    ready = false;
    // Stop in reverse start order so the api stops accepting traffic before workers go away.
    for (const handle of [...handles].reverse()) {
      try {
        await handle.stop();
      } catch (error) {
        logger.error({ err: error, role: handle.name }, "role failed to stop cleanly");
      }
    }
    await db.close();
    await telemetry.shutdown();
  };

  try {
    for (const role of config.KEEL_ROLES) {
      handles.push(await ROLE_STARTERS[role](ctx));
    }
  } catch (error) {
    await stopAll();
    throw error;
  }

  ready = true;
  logger.info({ roles: config.KEEL_ROLES, telemetry: telemetry.enabled }, "keel runtime started");

  let stopping: Promise<void> | undefined;
  return {
    stop: (reason) => {
      stopping ??= (async () => {
        logger.info({ reason }, "keel runtime stopping");
        await stopAll();
        logger.info("keel runtime stopped");
      })();
      return stopping;
    },
  };
}
