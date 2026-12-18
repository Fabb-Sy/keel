import { generateStructured } from "../shared/llm.js";
import { type AgentPorts, defineAgent, type LlmTrace } from "../types.js";
import {
  checkDraft,
  composeFollowUp,
  DEFAULT_SALES_POLICY,
  fallbackBody,
  type SalesFollowUpDecision,
  type SalesFollowUpPolicy,
  salesGate,
} from "./policy.js";
import { buildSalesFollowUpMessages, SALES_FOLLOW_UP_PROMPT_VERSION } from "./prompt.js";
import {
  SALES_FOLLOW_UP_OUTPUT,
  type SalesFollowUpContext,
  salesFollowUpContextSchema,
} from "./schema.js";
import { createSalesFollowUpTools } from "./tools.js";

export type SalesFollowUpPorts = Pick<AgentPorts, "llm" | "knowledge" | "clock">;

const AGENT = "sales-follow-up";

export function createSalesFollowUpAgent(options: { policy?: Partial<SalesFollowUpPolicy> } = {}) {
  const policy: SalesFollowUpPolicy = { ...DEFAULT_SALES_POLICY, ...options.policy };

  return defineAgent<SalesFollowUpContext, SalesFollowUpDecision, SalesFollowUpPorts>({
    name: AGENT,
    promptVersion: SALES_FOLLOW_UP_PROMPT_VERSION,
    contextSchema: salesFollowUpContextSchema,
    async run(context, ports) {
      const { lead } = context;
      const now = ports.clock.now();
      const base = { promptVersion: SALES_FOLLOW_UP_PROMPT_VERSION };

      // Proactive sends are deferred, never sent, during quiet hours or before the window opens.
      const gate = salesGate(lead, now, policy);
      if (!gate.open) {
        return {
          ...base,
          action: "none",
          reason: gate.reason,
          ...(gate.deferUntil === undefined ? {} : { deferUntil: gate.deferUntil }),
        };
      }

      const fallback = (llm?: LlmTrace): SalesFollowUpDecision => ({
        ...base,
        action: "reply",
        reason: "template_fallback",
        text: composeFollowUp(fallbackBody(lead), lead),
        ...(llm === undefined ? {} : { llm }),
      });

      const tools = createSalesFollowUpTools({ knowledge: ports.knowledge });
      const catalog = await tools.lookUpCatalog({
        courseTitle: lead.courseTitle,
        courseCode: lead.courseId,
      });
      if (!catalog.ok) {
        // A missing catalog must not block a price-free message; an outage defers the lead.
        if (catalog.error.kind === "not_found") return fallback();
        return { ...base, action: "none", reason: "knowledge_unavailable" };
      }
      const hits = catalog.value;
      if (hits.length === 0) return fallback();

      const result = await generateStructured(ports.llm, {
        output: SALES_FOLLOW_UP_OUTPUT,
        messages: buildSalesFollowUpMessages(context, hits),
        agent: AGENT,
        promptVersion: SALES_FOLLOW_UP_PROMPT_VERSION,
      });
      if (!result.ok) return fallback();
      const llm: LlmTrace = { model: result.value.model, usage: result.value.usage };
      const { message, citedChunkIds } = result.value.object;

      const cited = hits.filter((hit) => citedChunkIds.includes(hit.chunkId));
      if (
        cited.length === 0 ||
        citedChunkIds.some((id) => !cited.some((hit) => hit.chunkId === id)) ||
        !checkDraft(message, cited, lead).ok
      )
        return fallback(llm);
      return {
        ...base,
        action: "reply",
        reason: "follow_up",
        text: composeFollowUp(message, lead),
        citations: cited.map(({ documentId, chunkId, title, section }) => ({
          documentId,
          chunkId,
          title,
          section,
        })),
        llm,
      };
    },
  });
}

export const salesFollowUp = createSalesFollowUpAgent();

export type { SalesFollowUpDecision, SalesFollowUpReason } from "./policy.js";
export { SALES_FOLLOW_UP_PROMPT_VERSION } from "./prompt.js";
export type { SalesFollowUpContext } from "./schema.js";
