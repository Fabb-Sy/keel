import type { ChannelKind } from "@keel/core";
import type { Queryable } from "@keel/db/repos";

/**
 * Contract between intake (api role) and the worker role. The worker registers workflows under
 * these names and queues; intake enqueues them with plain SQL inside the intake transaction.
 */
export const CHAT_TURN_WORKFLOW = "chatTurn";
export const CHAT_QUEUE = "chat";
export const PENDING_TRANSITION_WORKFLOW = "pendingTransition";
/** Queue for approval transitions; the worker must register it (concurrency 1 is enough). */
export const PENDING_QUEUE = "pending";

/**
 * Single positional argument of `chatTurn` (Portable JSON). The workflow should load the inbox row
 * and answer the oldest unanswered inbox row of the conversation (QA #27/#28 cursor pattern), so
 * replies follow inbox order whatever order DBOS dequeues in.
 */
export interface ChatTurnInput {
  inboxEventId: string;
  channel: ChannelKind;
  accountId: string;
  chatId: string;
  conversationId: string;
  eventKey: string;
}

export const PENDING_TRANSITIONS = ["approve", "reject"] as const;
export type PendingTransition = (typeof PENDING_TRANSITIONS)[number];

/** Single positional argument of `pendingTransition` (Portable JSON). */
export interface PendingTransitionInput {
  pendingActionId: string;
  transition: PendingTransition;
  /** Telegram user id of the staff member who pressed the button. */
  actor: string;
  inboxEventId: string;
}

/** `<channel>:<chat_id>:<message_id>` (RND 6.1). */
export const chatTurnWorkflowId = (channel: ChannelKind, eventKey: string): string =>
  `${channel}:${eventKey}`;

/** `pending:<pending_action_id>:<transition>` (RND 6.4). */
export const pendingTransitionWorkflowId = (id: string, transition: PendingTransition): string =>
  `pending:${id}:${transition}`;

export interface EnqueueRequest {
  workflowName: string;
  queueName: string;
  workflowId: string;
  /** Every enqueue passes the release explicitly (RND 6.5). */
  appVersion: string;
  input: unknown;
  partitionKey?: string;
}

/**
 * Calls `dbos.enqueue_workflow` (SDK 5.8.0, migration 141) on the given connection, so it commits
 * or rolls back with the intake transaction. Idempotent on the workflow id: the function upserts
 * `workflow_status` on conflict and keeps the first input.
 */
export async function enqueueWorkflow(sql: Queryable, request: EnqueueRequest): Promise<string> {
  const [row] = await sql<{ id: string }[]>`
    select dbos.enqueue_workflow(
      workflow_name => ${request.workflowName}::text,
      queue_name => ${request.queueName}::text,
      positional_args => array[${JSON.stringify(request.input)}::json],
      workflow_id => ${request.workflowId}::text,
      app_version => ${request.appVersion}::text,
      queue_partition_key => ${request.partitionKey ?? null}::text
    ) as id`;
  if (!row) throw new Error("dbos.enqueue_workflow returned no row");
  return row.id;
}
