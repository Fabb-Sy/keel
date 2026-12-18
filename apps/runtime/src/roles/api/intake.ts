import { detectControlIntent } from "@keel/channels";
import type {
  DispatchState,
  InboundEvent,
  InboundMessage,
  InboundStatus,
  InboxEventId,
} from "@keel/core";
import {
  conversationIdFor,
  createConversationControlsRepo,
  createInboxRepo,
  createRuntimeFlagsRepo,
  createStatusEventsRepo,
  createSuppressionsRepo,
  type InboxEventRow,
  type Queryable,
  type TransactionalSql,
} from "@keel/db/repos";
import { z } from "zod";
import {
  CHAT_QUEUE,
  CHAT_TURN_WORKFLOW,
  type ChatTurnInput,
  chatTurnWorkflowId,
  enqueueWorkflow,
  PENDING_QUEUE,
  PENDING_TRANSITION_WORKFLOW,
  PENDING_TRANSITIONS,
  type PendingTransition,
  type PendingTransitionInput,
  pendingTransitionWorkflowId,
} from "./workflows.js";

/** Prefix of the Telegram button press message id (`cb-<callback_query.id>`, RND 6.1). */
const CALLBACK_PREFIX = "cb-";
const PENDING_ACTION_ID = z.uuid();

/** Hold through commit so the next guard check sees this transaction's control writes. */
export async function lockConversation(tx: Queryable, conversationId: string): Promise<void> {
  await tx`select pg_advisory_xact_lock(hashtextextended(${conversationId}, 0))`;
}

export type IntakeOutcome =
  | { kind: "duplicate"; eventKey: string }
  | {
      kind: "recorded";
      inboxEventId: InboxEventId;
      dispatchState: DispatchState;
      workflowId: string | null;
    }
  | { kind: "status"; duplicate: boolean }
  | {
      kind: "approval_refused";
      reason: "not_staff" | "bad_payload";
      callbackQueryId: string;
    };

/** A staff button press (signed callback data `<transition>:<pending_action_id>`). */
export interface ApprovalPayload {
  kind: "approval";
  pendingActionId: string;
  transition: PendingTransition;
  actor: string;
  callbackQueryId: string;
}

export function isApprovalEvent(event: InboundMessage): boolean {
  return event.channel === "telegram" && event.providerMessageId.startsWith(CALLBACK_PREFIX);
}

export function parseApprovalPayload(
  text: string,
): { transition: PendingTransition; pendingActionId: string } | undefined {
  const separator = text.indexOf(":");
  if (separator <= 0) return undefined;
  const transition = text.slice(0, separator);
  const pendingActionId = text.slice(separator + 1);
  if (!(PENDING_TRANSITIONS as readonly string[]).includes(transition)) return undefined;
  if (!PENDING_ACTION_ID.safeParse(pendingActionId).success) return undefined;
  return { transition: transition as PendingTransition, pendingActionId };
}

function readApprovalPayload(row: InboxEventRow): ApprovalPayload | undefined {
  const payload = row.payload;
  if (payload?.kind !== "approval") return undefined;
  const { pendingActionId, transition, actor, callbackQueryId } = payload;
  if (
    typeof pendingActionId !== "string" ||
    !PENDING_ACTION_ID.safeParse(pendingActionId).success ||
    typeof actor !== "string" ||
    typeof callbackQueryId !== "string" ||
    !(PENDING_TRANSITIONS as readonly unknown[]).includes(transition)
  ) {
    return undefined;
  }
  return {
    kind: "approval",
    pendingActionId,
    transition: transition as PendingTransition,
    actor,
    callbackQueryId,
  };
}

/**
 * Enqueues the workflow for an inbox row on the given transaction: `pendingTransition` for a
 * staff button press, otherwise `chatTurn` partitioned by conversation. Returns the workflow id.
 */
export async function enqueueForInboxRow(
  tx: Queryable,
  row: InboxEventRow,
  release: string,
): Promise<string> {
  const approval = readApprovalPayload(row);
  if (
    row.channel === "telegram" &&
    row.providerMessageId.startsWith(CALLBACK_PREFIX) &&
    !approval
  ) {
    throw new Error("Invalid approval inbox payload");
  }
  if (approval) {
    const input: PendingTransitionInput = {
      pendingActionId: approval.pendingActionId,
      transition: approval.transition,
      actor: approval.actor,
      inboxEventId: row.id,
    };
    return enqueueWorkflow(tx, {
      workflowName: PENDING_TRANSITION_WORKFLOW,
      queueName: PENDING_QUEUE,
      workflowId: pendingTransitionWorkflowId(approval.pendingActionId, approval.transition),
      appVersion: release,
      input,
    });
  }
  const input: ChatTurnInput = {
    inboxEventId: row.id,
    channel: row.channel,
    accountId: row.accountId,
    chatId: row.chatId,
    conversationId: row.conversationId,
    eventKey: row.eventKey,
  };
  return enqueueWorkflow(tx, {
    workflowName: CHAT_TURN_WORKFLOW,
    queueName: CHAT_QUEUE,
    workflowId: chatTurnWorkflowId(row.channel, row.eventKey),
    appVersion: release,
    input,
    partitionKey: row.conversationId,
  });
}

/**
 * Guard state of a conversation for an already recorded row: opt-out, then human takeover.
 * Used at intake (after the control intent is applied) and again by the relay (RND 6.5 step 8).
 */
export async function guardState(
  tx: Queryable,
  row: Pick<InboxEventRow, "channel" | "chatId" | "conversationId">,
): Promise<"skipped_suppressed" | "skipped_human" | null> {
  if (await createSuppressionsRepo({ sql: tx }).isSuppressed(row.channel, row.chatId)) {
    return "skipped_suppressed";
  }
  if ((await createConversationControlsRepo({ sql: tx }).getMode(row.conversationId)) === "human") {
    return "skipped_human";
  }
  return null;
}

export interface IntakeDeps {
  sql: TransactionalSql;
  /** `KEEL_RELEASE`, passed explicitly as `app_version` on every enqueue. */
  release: string;
  /** Telegram user ids allowed to press approval buttons (`STAFF_TELEGRAM_USER_IDS`). */
  staffTelegramUserIds: ReadonlySet<string>;
}

export interface Intake {
  /**
   * Records each event in its own transaction (RND 6.1): inbox insert, intake guards and the
   * DBOS enqueue commit together. Throws if any transaction fails, so the caller answers 500 and
   * the provider redelivers; already committed events are then deduplicated.
   */
  ingest(events: readonly InboundEvent[]): Promise<IntakeOutcome[]>;
}

export function createIntake(deps: IntakeDeps): Intake {
  const { sql, release } = deps;

  async function ingestMessage(event: InboundMessage): Promise<IntakeOutcome> {
    const conversationId = conversationIdFor(event.channel, event.chatId);
    return sql.begin("isolation level read committed", async (tx): Promise<IntakeOutcome> => {
      // FOR SHARE: setting or clearing the drain flag waits for this transaction (RND 6.5).
      const draining = await createRuntimeFlagsRepo({ sql: tx }).readDrainForShare();
      await lockConversation(tx, conversationId);
      const inbox = createInboxRepo({ sql: tx });
      // Inserted with a provisional state; nobody sees it before the final state is committed.
      const inserted = await inbox.record(event, "dispatched");
      if (inserted.status === "duplicate") return { kind: "duplicate", eventKey: event.eventKey };

      const intent = detectControlIntent(event.text);
      if (intent === "opt_out") {
        await createSuppressionsRepo({ sql: tx }).add({
          channel: event.channel,
          chatId: event.chatId,
          reason: "opt_out_keyword",
          source: "intake",
        });
      } else if (intent === "human") {
        await createConversationControlsRepo({ sql: tx }).setMode({
          conversationId,
          channel: event.channel,
          chatId: event.chatId,
          mode: "human",
          setBy: "intake",
          reason: "user_requested_human",
        });
      }

      const row = { channel: event.channel, chatId: event.chatId, conversationId };
      const state: DispatchState =
        (await guardState(tx, row)) ?? (draining ? "held_for_drain" : "dispatched");
      await inbox.setDispatchState(inserted.id, state);
      if (state !== "dispatched") {
        return {
          kind: "recorded",
          inboxEventId: inserted.id,
          dispatchState: state,
          workflowId: null,
        };
      }
      const stored = await inbox.getById(inserted.id);
      if (!stored) throw new Error("inbox row vanished inside its own transaction");
      const workflowId = await enqueueForInboxRow(tx, stored, release);
      return { kind: "recorded", inboxEventId: inserted.id, dispatchState: state, workflowId };
    });
  }

  async function ingestApproval(event: InboundMessage): Promise<IntakeOutcome> {
    const callbackQueryId = event.providerMessageId.slice(CALLBACK_PREFIX.length);
    // A valid signature proves the button is ours, not that the presser is staff (channels QA #2).
    if (!deps.staffTelegramUserIds.has(event.senderId)) {
      return { kind: "approval_refused", reason: "not_staff", callbackQueryId };
    }
    const parsed = parseApprovalPayload(event.text);
    if (!parsed) return { kind: "approval_refused", reason: "bad_payload", callbackQueryId };

    const payload: ApprovalPayload = {
      kind: "approval",
      ...parsed,
      actor: event.senderId,
      callbackQueryId,
    };
    return sql.begin("isolation level read committed", async (tx): Promise<IntakeOutcome> => {
      const draining = await createRuntimeFlagsRepo({ sql: tx }).readDrainForShare();
      await lockConversation(tx, conversationIdFor(event.channel, event.chatId));
      const inbox = createInboxRepo({ sql: tx });
      const state: DispatchState = draining ? "held_for_drain" : "dispatched";
      const inserted = await inbox.insert({
        channel: event.channel,
        accountId: event.accountId,
        eventKey: event.eventKey,
        chatId: event.chatId,
        conversationId: conversationIdFor(event.channel, event.chatId),
        providerMessageId: event.providerMessageId,
        senderId: event.senderId,
        body: event.text,
        payload: { ...payload },
        dispatchState: state,
      });
      if (inserted.status === "duplicate") return { kind: "duplicate", eventKey: event.eventKey };
      if (draining) {
        return {
          kind: "recorded",
          inboxEventId: inserted.id,
          dispatchState: state,
          workflowId: null,
        };
      }
      await inbox.setDispatchState(inserted.id, "dispatched");
      const stored = await inbox.getById(inserted.id);
      if (!stored) throw new Error("inbox row vanished inside its own transaction");
      const workflowId = await enqueueForInboxRow(tx, stored, release);
      return { kind: "recorded", inboxEventId: inserted.id, dispatchState: state, workflowId };
    });
  }

  async function ingestStatus(event: InboundStatus): Promise<IntakeOutcome> {
    const result = await sql.begin((tx) => createStatusEventsRepo({ sql: tx }).record(event));
    return { kind: "status", duplicate: result.status === "duplicate" };
  }

  return {
    async ingest(events) {
      const outcomes: IntakeOutcome[] = [];
      for (const event of events) {
        if (event.type === "status") {
          outcomes.push(await ingestStatus(event));
        } else if (isApprovalEvent(event)) {
          outcomes.push(await ingestApproval(event));
        } else {
          outcomes.push(await ingestMessage(event));
        }
      }
      return outcomes;
    },
  };
}
