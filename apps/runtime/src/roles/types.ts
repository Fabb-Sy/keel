import type { Config } from "@keel/config";
import type { DbClient } from "@keel/db";
import type { Logger } from "@keel/observability";

/** Shared dependencies handed to every role by the composition root. */
export interface RoleContext {
  config: Config;
  logger: Logger;
  db: DbClient;
  /** True once every role has started and until shutdown begins. */
  isReady(): boolean;
}

/** A started role. `stop` must be idempotent and finish in-flight work quickly. */
export interface RoleHandle {
  name: string;
  stop(): Promise<void>;
}
