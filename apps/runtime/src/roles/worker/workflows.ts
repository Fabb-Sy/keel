import { DBOS } from "@dbos-inc/dbos-sdk";
import { OutboxKey } from "@keel/core";
import type { OutboxEnqueueInput, PendingActionsRepo, PgOutboxRepo } from "@keel/db/repos";
import { z } from "zod";
import {
  CHAT_TURN_WORKFLOW,
  type ChatTurnInput,
  PENDING_QUEUE,
  PENDING_TRANSITION_WORKFLOW,
} from "../api/workflows.js";
import type { DispatchGuards } from "./guards.js";
import type { AgentRunner, AgentTurnOutcome, StaffNotifier } from "./ports.js";
import type { ReconcileReport, Reconciler } from "./reconciler.js";
import { SEND_STEP_CONFIG, type Sender, type SendResult } from "./send.js";
import { isTransientStepError } from "./send-errors.js";
import type { createPendingSweeper } from "./sweeper.js";
import { replyKey, type TurnLoader } from "./turn.js";

export const RECONCILE_WORKFLOW = "reconcileOutbox";
export const SWEEP_WORKFLOW = "sweepPendingActions";
/** Every 5 minutes, without backfilling missed ticks (RND 6.2 step 4, 6.4). */
export const MAINTENANCE_CRON = "*/5 * * * *";

/**
 * RND 6.5: 25 s in total for a turn's model work. The LLM layer already runs at most two model
 * attempts (failover included) inside one invocation, so the agent step itself is not retried by
 * DBOS: retrying it would multiply the attempts beyond the documented limit (LLM QA).
 */
export const AGENT_STEP_TIMEOUT_MS = 25_000;

export type ChatTurnResult =
  | { status: "nothing_to_answer" }
  | { status: "skipped"; inboxEventId: string; reason: string }
  | { status: "no_reply"; inboxEventId: string; reason: string }
  | { status: "handoff"; inboxEventId: string; reason: string; send?: SendResult }
  | { status: "replied"; inboxEventId: string; send: SendResult };

const chatTurnInputSchema = z.object({
  inboxEventId: z.uuid(),
  channel: z.enum(["web", "telegram", "whatsapp"]),
  accountId: z.string().min(1),
  chatId: z.string().min(1),
  conversationId: z.string().min(1),
  eventKey: z.string().min(1),
});

const pendingTransitionInputSchema = z.object({
  pendingActionId: z.uuid(),
  transition: z.enum(["approve", "reject", "expire"]),
  actor: z.string().min(1),
  inboxEventId: z.string().optional(),
});
export type PendingTransitionWorkflowInput = z.infer<typeof pendingTransitionInputSchema>;

/** Draft stored on an approval row: sent through the outbox when staff approve it. */
const outboxDraftSchema = z.object({
  outbox: z.object({
    key: z.string().min(1),
    channel: z.enum(["web", "telegram", "whatsapp"]),
    chatId: z.string().min(1),
    body: z.string().min(1),
    purpose: z.string().min(1),
    accountId: z.string().optional(),
    conversationId: z.string().nullable().optional(),
  }),
});

export type PendingTransitionResult =
  | { status: "ignored"; state: string }
  | { status: "approved"; send?: SendResult }
  | { status: "rejected" }
  | { status: "expired" }
  | { status: "resumed"; send: SendResult };

export interface WorkerWorkflowDeps {
  outbox: PgOutboxRepo;
  pending: PendingActionsRepo;
  turns: TurnLoader;
  guards: DispatchGuards;
  sender: Sender;
  agentRunner: AgentRunner;
  notifier: StaffNotifier;
  /** Records why an agent step failed (error name only: SDK messages can quote request bodies). */
  logger?: { warn(obj: Record<string, unknown>, msg: string): void };
  /** Human takeover per conversation; an agent handoff switches it to `human`. */
  recordHandoff(
    input: OutboxEnqueueInput & { conversationId: string; reason: string },
  ): Promise<void>;
  reconciler: Reconciler;
  sweeper: ReturnType<typeof createPendingSweeper>;
}

const step = <T>(name: string, fn: () => Promise<T>) => DBOS.runStep(fn, { name });

/**
 * Registers the worker's DBOS workflows. DBOS keeps a global registry, so call this exactly once
 * per process, after `DBOS.setConfig` and before `DBOS.launch()`. The names are the contract with
 * intake, which enqueues `chatTurn` and `pendingTransition` with plain SQL.
 */
export function registerWorkerWorkflows(deps: WorkerWorkflowDeps) {
  const { outbox, pending, notifier } = deps;

  async function chatTurnImpl(raw: ChatTurnInput): Promise<ChatTurnResult> {
    const input = chatTurnInputSchema.parse(raw);
    const turn = await step("pickTurn", () => deps.turns.nextUnanswered(input.conversationId));
    if (!turn) return { status: "nothing_to_answer" };

    const key = OutboxKey(replyKey(turn.inboxEventId));
    const base: Omit<OutboxEnqueueInput, "body"> = {
      key,
      channel: turn.channel,
      accountId: turn.accountId,
      chatId: turn.chatId,
      conversationId: turn.conversationId,
    };
    const notSent = (reason: string, purpose?: string) =>
      step("recordNotSent", () =>
        outbox.recordNotSent(purpose ? { ...base, purpose } : base, reason),
      );

    // Opted out or taken over already: answer nothing and spend no model quota.
    const before = await step("guardsBeforeAgent", () => deps.guards.checkBeforeAgent(base));
    if (!before.ok) {
      await notSent(`skipped:${before.reason}`);
      return { status: "skipped", inboxEventId: turn.inboxEventId, reason: before.reason };
    }

    const handoff = async (
      decision: Extract<AgentTurnOutcome, { kind: "handoff" }>,
    ): Promise<ChatTurnResult> => {
      // Commit the marker or notice and takeover together before either provider call.
      await step("recordHandoff", () =>
        deps.recordHandoff({
          ...base,
          conversationId: turn.conversationId,
          body: decision.text ?? "",
          reason: decision.reason,
        }),
      );
      await step("notifyHandoff", () =>
        notifier.notify({
          kind: "handoff",
          ref: turn.inboxEventId,
          summary: `handoff requested (${decision.reason}${decision.escalation ? `, ${decision.escalation}` : ""})`,
        }),
      );
      const result = {
        status: "handoff",
        inboxEventId: turn.inboxEventId,
        reason: decision.reason,
      } as const;
      return decision.text ? { ...result, send: await deps.sender.send(key) } : result;
    };

    let outcome: AgentTurnOutcome;
    try {
      outcome = await DBOS.runStep(
        () =>
          deps.agentRunner.run({
            turn: { ...turn, workflowKey: DBOS.workflowID ?? "" },
            signal: DBOS.stepStatus?.timeoutSignal ?? new AbortController().signal,
          }),
        { name: "agent", timeoutMS: AGENT_STEP_TIMEOUT_MS },
      );
    } catch (error) {
      // Mark the turn handled first, so a failing message cannot block its conversation.
      const transient = isTransientStepError(error);
      const reason = transient ? "agent_unavailable" : "agent_error";
      deps.logger?.warn(
        {
          workflowId: DBOS.workflowID,
          reason,
          error: error instanceof Error ? error.name : typeof error,
        },
        "agent step failed, handing off",
      );
      const result = await handoff({ kind: "handoff", agent: "support", reason });
      if (!transient) throw error;
      return result;
    }

    if (outcome.kind === "none") {
      await notSent(`no_reply:${outcome.reason}`, `${outcome.agent}:reply`);
      return { status: "no_reply", inboxEventId: turn.inboxEventId, reason: outcome.reason };
    }
    if (outcome.kind === "handoff") return handoff(outcome);

    const reply = outcome;
    await step("outboxInsert", () =>
      outbox.enqueue({
        ...base,
        body: reply.text,
        purpose: reply.scheduleFor
          ? `support:schedule:${reply.scheduleFor}`
          : `${reply.agent}:reply`,
      }),
    );
    const send = await deps.sender.send(key);
    return { status: "replied", inboxEventId: turn.inboxEventId, send };
  }

  async function pendingTransitionImpl(
    raw: PendingTransitionWorkflowInput,
  ): Promise<PendingTransitionResult> {
    const input = pendingTransitionInputSchema.parse(raw);
    const id = input.pendingActionId;
    const applied = await step("applyTransition", async () => {
      const changed = await pending.transition(id, input.transition, { resolvedBy: input.actor });
      if (changed || input.transition === "reject") return changed;
      // An app commit can survive a crash before DBOS checkpoints its result.
      // Only resume an unfinished approval owned by this actor. The outbox
      // key still fences concurrent replays, including after DBOS retention.
      const row = await pending.get(id);
      if (row?.resolvedBy !== input.actor) return null;
      if (input.transition === "expire") {
        return row.state === "expired" && row.kind === "send_retry" ? row : null;
      }
      return row.state === "approved" ? row : null;
    });
    if (!applied) {
      const current = await step("readPendingAction", () => pending.get(id));
      return { status: "ignored", state: current?.state ?? "missing" };
    }

    if (input.transition === "reject") return { status: "rejected" };
    if (input.transition === "expire") {
      if (applied.kind === "send_retry") {
        const key = OutboxKey(z.string().min(1).parse(applied.subjectRef));
        const remaining = z
          .int()
          .min(1)
          .max(SEND_STEP_CONFIG.maxAttempts - 1)
          .parse(applied.payload.remaining);
        const send = await deps.sender.send(
          key,
          { ...SEND_STEP_CONFIG, maxAttempts: remaining },
          id,
        );
        return { status: "resumed", send };
      }
      await step("notifyExpired", () =>
        notifier.notify({
          kind: "pending_expired",
          ref: id,
          summary: `a ${applied.kind} request expired without a decision`,
        }),
      );
      return { status: "expired" };
    }

    const draft = outboxDraftSchema.safeParse(applied.payload);
    if (!draft.success) {
      await step("completeApproval", () => pending.transition(id, "complete"));
      return { status: "approved" };
    }
    const { outbox: message } = draft.data;
    const key = OutboxKey(message.key);
    await step("outboxInsert", () =>
      outbox.enqueue({
        key,
        channel: message.channel,
        chatId: message.chatId,
        body: message.body,
        purpose: message.purpose,
        ...(message.accountId ? { accountId: message.accountId } : {}),
        conversationId: message.conversationId ?? null,
      }),
    );
    // Guards are rechecked inside the send step: a window that expired while the draft waited
    // for approval cancels the send instead of sending late (RND 6.3).
    const send = await deps.sender.send(key);
    await step("completeApproval", () => pending.transition(id, "complete"));
    return { status: "approved", send };
  }

  const chatTurn = DBOS.registerWorkflow(chatTurnImpl, { name: CHAT_TURN_WORKFLOW });
  const pendingTransition = DBOS.registerWorkflow(pendingTransitionImpl, {
    name: PENDING_TRANSITION_WORKFLOW,
  });

  async function reconcileImpl(_scheduledAt: Date, _context: unknown): Promise<void> {
    await DBOS.runStep(() => deps.reconciler.runOnce(), { name: "reconcile" });
  }

  async function sweepImpl(_scheduledAt: Date, _context: unknown): Promise<void> {
    const report = await DBOS.runStep(() => deps.sweeper.listOverdue(), { name: "listOverdue" });
    if (report.skipped) return;
    for (const pendingActionId of report.overdue) {
      await DBOS.startWorkflow(pendingTransition, {
        workflowID: `pending:${pendingActionId}:expire`,
        queueName: PENDING_QUEUE,
      })({ pendingActionId, transition: "expire", actor: "sweeper" });
    }
  }

  const reconcile = DBOS.registerWorkflow(reconcileImpl, { name: RECONCILE_WORKFLOW });
  const sweep = DBOS.registerWorkflow(sweepImpl, { name: SWEEP_WORKFLOW });

  return { chatTurn, pendingTransition, reconcile, sweep };
}

export type WorkerWorkflows = ReturnType<typeof registerWorkerWorkflows>;

/** Applies the maintenance crons ("when active": missed ticks are not backfilled). */
export async function applyWorkerSchedules(workflows: WorkerWorkflows): Promise<void> {
  await DBOS.applySchedules([
    {
      scheduleName: "outbox-reconciler",
      workflowFn: workflows.reconcile,
      schedule: MAINTENANCE_CRON,
      automaticBackfill: false,
    },
    {
      scheduleName: "pending-actions-sweeper",
      workflowFn: workflows.sweep,
      schedule: MAINTENANCE_CRON,
      automaticBackfill: false,
    },
  ]);
}

/** The reconciler's result type, re-exported for callers that run it by hand (`keel` CLI). */
export type { ReconcileReport };
