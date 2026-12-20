import { DBOS } from "@dbos-inc/dbos-sdk";
import { type Clock, systemClock } from "@keel/core";
import type { DbClient } from "@keel/db";
import {
  createConversationControlsRepo,
  createOutboxRepo,
  createPendingActionsRepo,
  createRuntimeFlagsRepo,
  createStudentDirectory,
  createSuppressionsRepo,
} from "@keel/db/repos";
import type { Logger } from "@keel/observability";
import { lockConversation } from "../api/intake.js";
import type { RoleContext, RoleHandle } from "../types.js";
import { configureDbos, registerQueues } from "./dbos.js";
import { createDispatchGuards, type DispatchGuard, type DispatchGuardDeps } from "./guards.js";
import type { AgentRunner, ChannelRegistry, StaffNotifier } from "./ports.js";
import { createReconciler } from "./reconciler.js";
import { createSender, SEND_STEP_CONFIG, type Sender } from "./send.js";
import { createOutboxStaffNotifier } from "./staff-notifier.js";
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
  createOutboxStaffNotifier,
  STAFF_ALERT_PURPOSE,
  staffAlertKey,
  staffAlertText,
} from "./staff-notifier.js";
export {
  bindingFor,
  createOfflineLlm,
  createSupportAgentRunner,
  ModelUnavailableError,
  type SupportRunnerDeps,
  toTurnOutcome,
} from "./support-runner.js";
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
  /** Log notifier; also the fallback of the Telegram staff chat delivery. */
  notifier: StaffNotifier;
  /**
   * Telegram staff chat (`TELEGRAM_STAFF_CHAT_ID`). With a Telegram channel configured, alerts
   * are also delivered there through the outbox; otherwise they are only logged.
   */
  staffChatId?: string;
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
  const directory = createStudentDirectory({ sql: db.sql });
  const guards = createDispatchGuards({
    async scheduleBinding(row) {
      const [match] = await directory.resolve(row.channel, row.chatId);
      return match?.studentId ?? null;
    },
    suppressions: createSuppressionsRepo({ sql: db.sql }),
    conversations: createConversationControlsRepo({ sql: db.sql }),
    flags: services.flags,
    channels: services.channels,
    privacy: input.privacy,
    ...(services.staffChatId ? { staffChatId: services.staffChatId } : {}),
    async ownsHandoff(row) {
      const [control] = await db.sql`
        select 1 from app.conversation_controls where conversation_id = ${row.conversationId}
          and channel = ${row.channel} and chat_id = ${row.chatId}
          and mode = 'human' and set_by = ${`agent:support:${row.key}`}`;
      return !!control;
    },
    ...(services.budgetExhausted ? { budgetExhausted: services.budgetExhausted } : {}),
    ...(services.proactiveEligibility
      ? { proactiveEligibility: services.proactiveEligibility }
      : {}),
    ...(services.extraGuards ? { extra: services.extraGuards } : {}),
  });
  const logger = {
    warn: (obj: Record<string, unknown>, msg: string) => input.logger.warn(obj, msg),
  };
  // The staff notifier sends through the sender, and the sender alerts through the notifier:
  // bind the sender lazily. One attempt per alert, never the reply retry ladder.
  let sender: Sender | undefined;
  const notifier =
    services.staffChatId && services.channels.telegram
      ? createOutboxStaffNotifier({
          chatId: services.staffChatId,
          outbox,
          attempt: (key) => {
            if (!sender) throw new Error("sender not ready");
            return sender.attempt(key, { ...SEND_STEP_CONFIG, maxAttempts: 1 });
          },
          fallback: services.notifier,
          logger,
        })
      : services.notifier;
  sender = createSender({ outbox, guards, channels: services.channels, notifier, logger });
  return {
    outbox,
    pending,
    guards,
    turns: createTurnLoader({ sql: db.sql }),
    sender,
    agentRunner: services.agentRunner,
    notifier,
    logger,
    async recordHandoff(row) {
      await db.sql.begin(async (tx) => {
        await lockConversation(tx, row.conversationId);
        // Only the first insert can claim takeover. Replays leave later staff changes intact.
        await tx`
          with notice as (
            insert into app.outbox_messages
              (key, channel, account_id, chat_id, conversation_id, body, purpose, state, reason)
            values (${row.key}, ${row.channel}, ${row.accountId ?? "default"}, ${row.chatId},
              ${row.conversationId}, ${row.body}, 'support:handoff',
              ${row.body ? "pending" : "cancelled"}, ${row.body ? null : `handoff:${row.reason}`})
            on conflict (key) do nothing returning conversation_id, channel, chat_id
          )
          insert into app.conversation_controls (conversation_id, channel, chat_id, mode, set_by, reason)
          select conversation_id, channel, chat_id, 'human', ${`agent:support:${row.key}`}, ${`handoff:${row.reason}`}
          from notice
          on conflict (conversation_id) do update set mode = 'human', set_by = excluded.set_by,
            reason = excluded.reason, updated_at = now()
          where app.conversation_controls.mode = 'agent'`;
      });
    },
    reconciler: createReconciler({
      sql: maintenance.sql,
      outbox: createOutboxRepo({ db: maintenance.db }),
      notifier,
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
