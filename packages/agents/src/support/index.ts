import { generateStructured } from "../shared/llm.js";
import { detectLanguage, type Language } from "../shared/text.js";
import { type AgentPorts, defineAgent, type LlmTrace } from "../types.js";
import {
  checkAnswer,
  ESCALATION_BY_REASON,
  type HandoffReason,
  handoffText,
  hasPersonalScheduleIntent,
  modelHandoffReason,
  routeDeterministically,
  type SupportDecision,
  type SupportReason,
  scheduleText,
  TEMPLATES,
} from "./policy.js";
import { buildSupportMessages, SUPPORT_PROMPT_VERSION } from "./prompt.js";
import { SUPPORT_OUTPUT, type SupportContext, supportContextSchema } from "./schema.js";
import { createSupportTools, type SupportTools } from "./tools.js";

export type SupportPorts = Pick<AgentPorts, "llm" | "knowledge" | "students" | "clock">;

export interface SupportAgentOptions {
  /** Minimum retrieval score (`KB_MIN_SCORE`); hits below it do not count as evidence. */
  minScore?: number;
}

const AGENT = "support";

export function createSupportAgent(options: SupportAgentOptions = {}) {
  const minScore = options.minScore ?? 0;

  return defineAgent<SupportContext, SupportDecision, SupportPorts>({
    name: AGENT,
    promptVersion: SUPPORT_PROMPT_VERSION,
    contextSchema: supportContextSchema,
    async run(context, ports) {
      const now = ports.clock.now();
      const tools = createSupportTools({
        knowledge: ports.knowledge,
        students: ports.students,
        boundStudentId: context.binding?.studentId ?? null,
        now,
        minScore,
      });
      let language: Language = detectLanguage(context.text);

      const decide = (
        action: SupportDecision["action"],
        reason: SupportReason,
        extra: Partial<SupportDecision> = {},
      ): SupportDecision => ({ action, reason, promptVersion: SUPPORT_PROMPT_VERSION, ...extra });

      const handoff = (reason: HandoffReason, llm?: LlmTrace): SupportDecision =>
        decide("handoff", reason, {
          text: handoffText(language, now, reason),
          escalation: ESCALATION_BY_REASON[reason],
          ...(llm === undefined ? {} : { llm }),
        });

      const schedule = async (llm?: LlmTrace): Promise<SupportDecision> => {
        const trace = llm === undefined ? {} : { llm };
        const result = await tools.getMySchedule();
        if (result.ok) {
          return decide("reply", "schedule", {
            text: scheduleText(result.value, language),
            ...trace,
          });
        }
        if (result.error.kind === "unbound") {
          return decide("reply", "schedule_unbound", {
            text: TEMPLATES.scheduleUnbound[language],
            ...trace,
          });
        }
        return handoff("schedule_unavailable", llm);
      };

      if (context.text.trim().length === 0) return decide("none", "empty_message");

      const route = routeDeterministically(context.text);
      if (route?.kind === "opt_out_help")
        return decide("reply", "opt_out_help", { text: TEMPLATES.optOutHelp[language] });
      if (route?.kind === "greeting") {
        return decide("reply", "greeting", { text: TEMPLATES.greeting[language] });
      }
      if (route?.kind === "handoff") return handoff(route.reason);
      if (route?.kind === "other_person_data") {
        return decide("reply", "other_person_data", { text: TEMPLATES.otherPersonData[language] });
      }
      if (route?.kind === "own_schedule") return schedule();

      return answerFromKnowledge(context, ports, tools, {
        decide,
        handoff,
        schedule,
        setLanguage: (value) => {
          language = value;
        },
      });
    },
  });
}

async function answerFromKnowledge(
  context: SupportContext,
  ports: SupportPorts,
  tools: SupportTools,
  helpers: {
    decide: (
      action: SupportDecision["action"],
      reason: SupportReason,
      extra?: Partial<SupportDecision>,
    ) => SupportDecision;
    handoff: (reason: HandoffReason, llm?: LlmTrace) => SupportDecision;
    schedule: (llm?: LlmTrace) => Promise<SupportDecision>;
    setLanguage: (language: Language) => void;
  },
): Promise<SupportDecision> {
  const { decide, handoff, schedule } = helpers;
  const search = await tools.searchKnowledge({ query: context.text.trim().slice(0, 500) });
  if (!search.ok) {
    return search.error.kind === "unavailable"
      ? handoff("knowledge_unavailable")
      : handoff("low_confidence");
  }
  const hits = search.value;

  const result = await generateStructured(ports.llm, {
    output: SUPPORT_OUTPUT,
    messages: buildSupportMessages(context, hits),
    agent: AGENT,
    promptVersion: SUPPORT_PROMPT_VERSION,
  });
  if (!result.ok) return handoff("llm_error");

  const { object: output, model, usage } = result.value;
  const llm: LlmTrace = { model, usage };
  helpers.setLanguage(output.language);

  if (output.handoffReason !== "none" && output.handoffReason !== "missing_evidence") {
    return handoff(modelHandoffReason(output), llm);
  }
  switch (output.kind) {
    case "personal_schedule":
      return hasPersonalScheduleIntent(context.text)
        ? schedule(llm)
        : handoff("low_confidence", llm);
    case "other_person_data":
      return decide("reply", "other_person_data", {
        text: TEMPLATES.otherPersonData[output.language],
        llm,
      });
    case "out_of_scope":
      return decide("reply", "out_of_scope", { text: TEMPLATES.outOfScope[output.language], llm });
    case "handoff":
      return handoff(modelHandoffReason(output), llm);
    case "answer": {
      // FR-17 low confidence: no evidence above the score threshold means no answer.
      if (hits.length === 0 || output.handoffReason === "missing_evidence")
        return handoff("low_confidence", llm);
      const check = checkAnswer(output, hits);
      if (!check.ok) return handoff(check.reason, llm);
      return decide("reply", "answered", { text: check.text, citations: check.citations, llm });
    }
  }
}

/** Support agent with default options; the composition root may build its own with `minScore`. */
export const support = createSupportAgent();

export type { SupportDecision, SupportReason } from "./policy.js";
export { SUPPORT_PROMPT_VERSION } from "./prompt.js";
export type { SupportContext } from "./schema.js";
