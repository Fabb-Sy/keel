import type { Clock, KnowledgePort, LlmPort, LlmUsage } from "@keel/core";
import type { z } from "zod";
import type { StudentDirectory } from "./student-directory.js";

export type AgentName = "support" | "sales-follow-up" | "retention";

/**
 * What the worker should do next. The agent never performs the action itself:
 * - `reply`: send `text` to the conversation (or to the lead, for proactive agents).
 * - `handoff`: switch the conversation to `human`, alert staff, and send `text` as the notice.
 * - `none`: do nothing now. `deferUntil` asks for a re-run at that time (quiet hours, too early).
 * - `propose`: queue `text` for staff approval (retention). Nothing is sent before approval.
 */
export type AgentAction = "reply" | "handoff" | "none" | "propose";

/** Staff escalation codes from the Demo Academy handoff SOP. */
export type EscalationCode =
  "ESC-ADMIN" | "ESC-REFUND" | "ESC-DISPUTE" | "ESC-PRIVACY" | "ESC-TECH";

export interface Citation {
  documentId: string;
  chunkId: string;
  title: string;
  section: string;
}

/** Served model and usage of the LLM call behind a decision, for the cost ledger and trace. */
export interface LlmTrace {
  model: string;
  usage: LlmUsage;
}

export interface AgentDecision<TReason extends string = string> {
  action: AgentAction;
  text?: string;
  citations?: Citation[];
  /** Machine-readable reason code; stable across prompt versions so dashboards can count it. */
  reason: TReason;
  promptVersion: string;
  /** Set on `handoff` so the staff alert is routed to the right owner. */
  escalation?: EscalationCode;
  /** Set on a deferred `none`: the earliest time the worker should re-run the agent. */
  deferUntil?: Date;
  /** Present only when a model call produced (part of) the decision. */
  llm?: LlmTrace;
}

/**
 * Everything an agent may touch. Agents get ports, never adapters, and do no I/O of their own:
 * the worker runs `run` inside a DBOS step and performs the returned action through the outbox.
 */
export interface AgentPorts {
  llm: LlmPort;
  knowledge: KnowledgePort;
  students: StudentDirectory;
  clock: Clock;
}

/**
 * The contract the worker role calls. Validate untrusted or JSON-revived input with
 * `contextSchema` first (dates arrive as strings from a workflow input); `run` assumes a parsed
 * context. Transient port failures propagate as thrown `RetryableError` for DBOS to retry;
 * every business outcome is a decision.
 */
export interface AgentRunner<
  TContext,
  TDecision extends AgentDecision = AgentDecision,
  TPorts extends Partial<AgentPorts> = AgentPorts,
> {
  readonly name: AgentName;
  readonly promptVersion: string;
  readonly contextSchema: z.ZodType<TContext>;
  run(context: TContext, ports: TPorts): Promise<TDecision>;
}

export function defineAgent<
  TContext,
  TDecision extends AgentDecision,
  TPorts extends Partial<AgentPorts>,
>(agent: AgentRunner<TContext, TDecision, TPorts>): AgentRunner<TContext, TDecision, TPorts> {
  return Object.freeze(agent);
}
