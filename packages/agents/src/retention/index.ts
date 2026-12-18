import { generateStructured } from "../shared/llm.js";
import { type AgentPorts, defineAgent, type LlmTrace } from "../types.js";
import {
  composeCheckIn,
  DEFAULT_RETENTION_POLICY,
  evaluateRetentionEligibility,
  fallbackBody,
  type RetentionDecision,
  type RetentionPolicy,
} from "./policy.js";
import { buildRetentionMessages, RETENTION_PROMPT_VERSION } from "./prompt.js";
import { RETENTION_OUTPUT, type RetentionContext, retentionContextSchema } from "./schema.js";
import { createRetentionTools } from "./tools.js";

export type RetentionPorts = Pick<AgentPorts, "llm" | "students" | "clock">;

const AGENT = "retention";

export function createRetentionAgent(options: { policy?: Partial<RetentionPolicy> } = {}) {
  const policy: RetentionPolicy = { ...DEFAULT_RETENTION_POLICY, ...options.policy };

  return defineAgent<RetentionContext, RetentionDecision, RetentionPorts>({
    name: AGENT,
    promptVersion: RETENTION_PROMPT_VERSION,
    contextSchema: retentionContextSchema,
    async run(context, ports) {
      const now = ports.clock.now();
      const base = { promptVersion: RETENTION_PROMPT_VERSION };
      const tools = createRetentionTools({
        students: ports.students,
        studentId: context.studentId,
        now,
      });

      const lookup = await tools.getCandidateRecord();
      if (!lookup.ok) {
        const reason = lookup.error.kind === "not_found" ? "student_not_found" : "sis_unavailable";
        return { ...base, action: "none", reason };
      }
      const record = lookup.value;
      if (record.studentId !== context.studentId)
        return { ...base, action: "none", reason: "sis_unavailable" };

      const eligibility = evaluateRetentionEligibility(record, now, policy);
      if (eligibility.status === "ineligible") {
        return { ...base, action: "none", reason: eligibility.reason, eligibility };
      }
      if (eligibility.status === "holdout") {
        return { ...base, action: "none", reason: "holdout", eligibility };
      }
      // The eligibility rule guarantees a contact; keep the type checker honest.
      const recipient = record.contact?.kind ?? "student";

      const fallback = (llm?: LlmTrace): RetentionDecision => ({
        ...base,
        action: "propose",
        reason: "template_fallback",
        // The fallback template only uses known placeholders, so it always composes.
        text: composeCheckIn(fallbackBody(recipient, record.language), record) ?? "",
        eligibility,
        ...(llm === undefined ? {} : { llm }),
      });

      const result = await generateStructured(ports.llm, {
        output: RETENTION_OUTPUT,
        messages: buildRetentionMessages({
          recipient,
          missedSessions: eligibility.missedSessionIds.length,
          language: record.language,
        }),
        agent: AGENT,
        promptVersion: RETENTION_PROMPT_VERSION,
      });
      if (!result.ok) return fallback();
      const llm: LlmTrace = { model: result.value.model, usage: result.value.usage };

      const text = composeCheckIn(result.value.object.message, record);
      if (text === null) return fallback(llm);

      // Always a proposal: staff approve, edit or reject in Telegram, and the send step re-runs
      // every dispatch guard (quiet hours included) after approval.
      return { ...base, action: "propose", reason: "draft_ready", text, eligibility, llm };
    },
  });
}

export const retention = createRetentionAgent();

export type { RetentionDecision, RetentionEligibility, RetentionReason } from "./policy.js";
export { RETENTION_PROMPT_VERSION } from "./prompt.js";
export type { RetentionContext } from "./schema.js";
