import {
  createSupportAgent,
  type StudentDirectory,
  type SupportContext,
  type SupportDecision,
} from "@keel/agents";
import {
  type ChannelKind,
  type Clock,
  isRetryableError,
  type KnowledgePort,
  type LlmPort,
  RetryableError,
  systemClock,
} from "@keel/core";
import type { IdentityMatch } from "@keel/db/repos";
import {
  type AgentRunner,
  type AgentTurnOutcome,
  createCannedAgentRunner,
  type TurnContext,
} from "./ports.js";

/** Thrown by the offline model port: this turn needs a model and none is configured. */
export class ModelUnavailableError extends Error {
  constructor() {
    super("no LLM provider configured");
    this.name = "ModelUnavailableError";
  }
}

/**
 * Model access for a keyless stack. Generation throws `ModelUnavailableError`, so the runner
 * answers that turn with the canned reply; embedding reports a failure, so knowledge search falls
 * back to lexical ranking. Deterministic support routes never call the model and keep working.
 */
export function createOfflineLlm(): { forChannel(channel: ChannelKind): LlmPort } {
  const port: LlmPort = {
    async generateObject() {
      throw new ModelUnavailableError();
    },
    async embed() {
      return { ok: false, error: { kind: "budget_exhausted" } };
    },
  };
  return { forChannel: () => port };
}

const MAX_TEXT = 4_000;
const MAX_HISTORY = 50;

export interface SupportRunnerDeps {
  /** Chat → student binding (`app.channel_identities` / `sis` contacts). Never message text. */
  identity: { resolve(channel: ChannelKind, chatId: string): Promise<IdentityMatch[]> };
  /** Company brain. The agent searches with the public audience; drafts are never indexed. */
  knowledge: KnowledgePort | ((llm: LlmPort) => KnowledgePort);
  /** Bound per channel so each turn is charged to its own budget slice (RND 3.5). */
  llm: { forChannel(channel: ChannelKind): LlmPort };
  students: StudentDirectory;
  /** `KB_MIN_SCORE`. */
  minScore: number;
  clock?: Clock;
  logger?: { info(obj: Record<string, unknown>, msg: string): void };
}

/**
 * The student this chat may act for, or `null`. A chat that resolves to more than one student
 * (a guardian of siblings, or a number shared between records) is ambiguous: the agent then
 * treats the chat as unbound and never guesses whose schedule to show.
 */
export function bindingFor(matches: readonly IdentityMatch[]): SupportContext["binding"] {
  const [match] = matches;
  if (!match || matches.length !== 1) return null;
  return { studentId: match.studentId, role: match.kind };
}

/** Maps an agent decision to the worker's outcome. Support never proposes; that is `none`. */
export function toTurnOutcome(decision: SupportDecision): AgentTurnOutcome {
  const agent = "support";
  const text = decision.text?.trim();
  switch (decision.action) {
    case "reply":
      // Refusals (other people's data, out of scope) are replies with their fixed template.
      return text
        ? { kind: "reply", agent, text }
        : { kind: "none", agent, reason: `${decision.reason}:empty` };
    case "handoff":
      return {
        kind: "handoff",
        agent,
        reason: decision.reason,
        ...(text ? { text } : {}),
        ...(decision.escalation ? { escalation: decision.escalation } : {}),
      };
    default:
      return { kind: "none", agent, reason: decision.reason };
  }
}

/**
 * The real chat-turn runner: resolves the bound student, builds the support agent context from
 * the turn, runs the agent with channel-bound model access, and maps its decision. Business
 * outcomes come back as data; transient port failures (`RetryableError`) propagate to the
 * workflow, which marks the turn handled and alerts staff.
 */
export function createSupportAgentRunner(deps: SupportRunnerDeps): AgentRunner {
  const agent = createSupportAgent({ minScore: deps.minScore });
  const clock = deps.clock ?? systemClock;

  async function contextFor(turn: TurnContext): Promise<SupportContext> {
    const privateChat =
      turn.channel !== "web" &&
      turn.senderId === turn.chatId &&
      !(turn.channel === "telegram" && turn.chatId.startsWith("-"));
    const binding = privateChat
      ? bindingFor(await deps.identity.resolve(turn.channel, turn.chatId))
      : null;
    return agent.contextSchema.parse({
      channel: turn.channel,
      conversationId: turn.conversationId,
      text: turn.text.slice(0, MAX_TEXT),
      history: turn.history
        .slice(-MAX_HISTORY)
        .map((item) => ({ role: item.role, text: item.text.slice(0, MAX_TEXT) })),
      binding,
    });
  }

  const offlineReply = createCannedAgentRunner();

  return {
    async run(input) {
      const { turn, signal } = input;
      signal.throwIfAborted();
      try {
        const context = await contextFor(turn);
        signal.throwIfAborted();
        const llm = deps.llm.forChannel(turn.channel);
        const decision = await agent.run(context, {
          llm,
          knowledge: typeof deps.knowledge === "function" ? deps.knowledge(llm) : deps.knowledge,
          students: deps.students,
          clock,
        });
        // A late result after the step deadline is discarded, so nothing is sent twice.
        signal.throwIfAborted();
        deps.logger?.info(
          {
            agent: agent.name,
            action: decision.action,
            reason: decision.reason,
            promptVersion: decision.promptVersion,
            bound: context.binding !== null,
            citations: decision.citations?.length ?? 0,
          },
          "agent decision",
        );
        const outcome = toTurnOutcome(decision);
        if (decision.reason === "schedule" && outcome.kind === "reply" && context.binding)
          outcome.scheduleFor = context.binding.studentId;
        return outcome;
      } catch (error) {
        // SDK and driver exceptions can quote request bodies. DBOS records thrown errors.
        signal.throwIfAborted();
        if (error instanceof ModelUnavailableError) {
          deps.logger?.info({ agent: agent.name, action: "canned" }, "agent decision");
          return offlineReply.run(input);
        }
        if (isRetryableError(error)) throw new RetryableError("support unavailable");
        throw new Error("support agent failed");
      }
    },
  };
}
