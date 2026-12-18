import type { Config } from "@keel/config";
import type { DbClient } from "@keel/db";
import type { Logger } from "@keel/observability";
import type { RuntimeServices } from "../services.js";

/** Shared dependencies handed to every role by the composition root. */
export interface RoleContext {
  config: Config;
  logger: Logger;
  db: DbClient;
  /** Separate pool for worker maintenance so sweeps cannot starve intake. */
  maintenanceDb?: DbClient;
  /** Adapters shared by every role (channels, flags, budget, llm, worker collaborators). */
  services: RuntimeServices;
  /** True once every role has started and until shutdown begins. */
  isReady(): boolean;
}

/** A started role. `stop` must be idempotent and finish in-flight work quickly. */
export interface RoleHandle {
  name: string;
  stop(): Promise<void>;
}
