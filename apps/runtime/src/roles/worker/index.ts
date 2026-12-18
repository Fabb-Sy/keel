import { DBOS } from "@dbos-inc/dbos-sdk";
import { type Clock, systemClock } from "@keel/core";
import type { DbClient } from "@keel/db";
import {
  createConversationControlsRepo,
  createOutboxRepo,
  createPendingActionsRepo,
  createRuntimeFlagsRepo,
  createSuppressionsRepo,
} from "@keel/db/repos";
import type { Logger } from "@keel/observability";
import type { RoleContext, RoleHandle } from "../types.js";
import { configureDbos, registerQueues } from "./dbos.js";
import { createDispatchGuards, type DispatchGuard, type DispatchGuardDeps } from "./guards.js";
import type { AgentRunner, ChannelRegistry, StaffNotifier } from "./ports.js";
import { createReconciler } from "./reconciler.js";
import { createSender } from "./send.js";
import { createPendingSweeper } from "./sweeper.js";
import { createTurnLoader } from "./turn.js";
import {
  applyWorkerSchedules,
  registerWorkerWorkflows,
  type WorkerWorkflowDeps,
} from "./workflows.js";

export {
  configureDbos,
  DBOS_POOL_SIZE,
  INGEST_QUEUE,
  QUEUE_OPTIONS,
  RETENTION_QUEUE,
  registerQueues,
} from "./dbos.js";
export { createDispatchGuards, type DispatchGuard, parsePurpose } from "./guards.js";
export {
  type AgentRunner,
  type AgentTurnOutcome,
  type ChannelRegistry,
  createCannedAgentRunner,
  createLogNotifier,
  type StaffNotifier,
  type TurnContext,
} from "./ports.js";
export { createReconciler, type ReconcileReport } from "./reconciler.js";
export { createSender, SEND_STEP_CONFIG, type SendResult } from "./send.js";
export { ClaimReleasedError, shouldRetrySend } from "./send-errors.js";
export { createSendFetch } from "./send-fetch.js";
export {
  applyWorkerSchedules,
  type ChatTurnResult,
  registerWorkerWorkflows,
  type WorkerWorkflows,
} from "./workflows.js";

/** Collaborators the composition root hands to the worker. */
export interface WorkerServices {
  channels: ChannelRegistry;
  agentRunner: AgentRunner;
  notifier: StaffNotifier;
  flags: DispatchGuardDeps["flags"] & { isDraining(): Promise<boolean> };
  budgetExhausted?: DispatchGuardDeps["budgetExhausted"];
  proactiveEligibility?: DispatchGuard;
  extraGuards?: readonly DispatchGuard[];
}

/** Builds every worker dependency from the shared database client. Used by the role and tests. */
export function createWorkerDeps(input: {
  db: DbClient;
  maintenanceDb?: DbClient;
  services: WorkerServices;
  privacy: DispatchGuardDeps["privacy"];
  logger: Pick<Logger, "warn">;
  clock?: Clock;
}): WorkerWorkflowDeps {
  const { db, services } = input;
  const clock = input.clock ?? systemClock;
  const outbox = createOutboxRepo({ db: db.db });
  const maintenance = input.maintenanceDb ?? db;
  const pending = createPendingActionsRepo({ db: maintenance.db });
  const cronFlags = input.maintenanceDb
    ? createRuntimeFlagsRepo({ sql: maintenance.sql })
    : services.flags;
  const guards = createDispatchGuards({
    suppressions: createSuppressionsRepo({ sql: db.sql }),
    conversations: createConversationControlsRepo({ sql: db.sql }),
    flags: services.flags,
    channels: services.channels,
    privacy: input.privacy,
    ...(services.budgetExhausted ? { budgetExhausted: services.budgetExhausted } : {}),
    ...(services.proactiveEligibility
      ? { proactiveEligibility: services.proactiveEligibility }
      : {}),
    ...(services.extraGuards ? { extra: services.extraGuards } : {}),
  });
  const logger = {
    warn: (obj: Record<string, unknown>, msg: string) => input.logger.warn(obj, msg),
  };
  return {
    outbox,
    pending,
    guards,
    turns: createTurnLoader({ sql: db.sql }),
    sender: createSender({
      outbox,
      guards,
      channels: services.channels,
      notifier: services.notifier,
      logger,
    }),
    agentRunner: services.agentRunner,
    notifier: services.notifier,
    reconciler: createReconciler({
      sql: maintenance.sql,
      outbox: createOutboxRepo({ db: maintenance.db }),
      notifier: services.notifier,
      channels: services.channels,
      flags: cronFlags,
      clock,
    }),
    sweeper: createPendingSweeper({ pending, flags: cronFlags, ...(input.clock ? { clock } : {}) }),
  };
}

const SHUTDOWN_WAIT_MS = 10_000;

/**
 * Worker role: configures DBOS (system schema `dbos` in the app database, version from
 * `KEEL_RELEASE`), registers the workflows, launches, then registers queues and crons. Never
 * called by `--self-check`, which must not start a second executor (QA #33).
 */
export async function startWorkerRole(ctx: RoleContext): Promise<RoleHandle> {
  const logger = ctx.logger.child({ role: "worker" });
  const { config } = ctx;
  if (await ctx.services.worker.flags.isDraining()) {
    logger.warn("worker starting with maintenance paused for drain");
  }
  configureDbos({ databaseUrl: config.DATABASE_URL, release: config.KEEL_RELEASE, logger });
  const workflows = registerWorkerWorkflows(
    createWorkerDeps({
      db: ctx.db,
      ...(ctx.maintenanceDb ? { maintenanceDb: ctx.maintenanceDb } : {}),
      services: ctx.services.worker,
      privacy: {
        dataClass: config.PRIVACY_DATA_CLASS,
        whatsappMode: config.WHATSAPP_MODE,
        allowTrainingProviders: config.LLM_ALLOW_TRAINING_PROVIDERS,
      },
      logger,
    }),
  );
  await DBOS.launch();
  try {
    await registerQueues();
    await applyWorkerSchedules(workflows);
  } catch (error) {
    await DBOS.shutdown();
    throw error;
  }
  logger.info({ release: config.KEEL_RELEASE }, "worker role started");

  let stopped = false;
  return {
    name: "worker",
    stop: async () => {
      if (stopped) return;
      stopped = true;
      await DBOS.shutdown({ workflowCompletionTimeoutMS: SHUTDOWN_WAIT_MS });
      logger.info("worker role stopped");
    },
  };
}
