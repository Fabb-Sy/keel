import type { Config, Role } from "@keel/config";
import { createDb } from "@keel/db";
import { type Logger, setupTelemetry } from "@keel/observability";
import { startApiRole } from "./roles/api/index.js";
import { startMcpRole } from "./roles/mcp/index.js";
import type { RoleContext, RoleHandle } from "./roles/types.js";
import { startWorkerRole } from "./roles/worker/index.js";
import { createRuntimeServices } from "./services.js";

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
  // RND 3.4 reserves five of eight app connections for chat and intake.
  const hasWorker = config.KEEL_ROLES.includes("worker");
  const db = createDb(config.DATABASE_URL, {
    max: hasWorker ? 5 : 8,
    applicationName: `keel-${config.KEEL_ROLES.join("+")}`,
  });
  const maintenanceDb = hasWorker
    ? createDb(config.DATABASE_URL, { max: 3, applicationName: "keel-maintenance" })
    : undefined;
  const closePools = () => Promise.all([db.close(), maintenanceDb?.close()]);

  let services: ReturnType<typeof createRuntimeServices>;
  try {
    services = createRuntimeServices({ config, logger, db });
  } catch (error) {
    await closePools();
    await telemetry.shutdown();
    throw error;
  }

  let ready = false;
  const ctx: RoleContext = {
    config,
    logger,
    db,
    services,
    isReady: () => ready,
    ...(maintenanceDb ? { maintenanceDb } : {}),
  };
  const handles: RoleHandle[] = [];

  const stopAll = async () => {
    ready = false;
    // Stop in reverse start order so the api stops accepting traffic before workers go away.
    for (const handle of [...handles].reverse()) {
      try {
        await handle.stop();
      } catch {
        logger.error({ role: handle.name }, "role failed to stop cleanly");
      }
    }
    await closePools();
    await telemetry.shutdown();
  };

  try {
    // Open intake only once the local executor has migrated DBOS and registered its queues.
    const roles = [...config.KEEL_ROLES].sort((a, b) => Number(a === "api") - Number(b === "api"));
    for (const role of roles) {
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
