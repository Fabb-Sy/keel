import {
  type KnowledgeError,
  type KnowledgeHit,
  type KnowledgePort,
  ok,
  type Result,
} from "@keel/core";
import { z } from "zod";
import { publicEvidence } from "../shared/evidence.js";

export const MAX_CATALOG_HITS = 5;

export const catalogLookupInput = z.object({
  courseTitle: z.string().trim().min(1).max(120),
  courseCode: z.string().trim().min(1).max(40),
});

export interface SalesFollowUpTools {
  /** Public catalog excerpts for one course; the only source of prices for this agent. */
  lookUpCatalog(
    input: z.input<typeof catalogLookupInput>,
  ): Promise<Result<KnowledgeHit[], KnowledgeError>>;
}

export function createSalesFollowUpTools(deps: { knowledge: KnowledgePort }): SalesFollowUpTools {
  return {
    async lookUpCatalog(input) {
      const { courseTitle, courseCode } = catalogLookupInput.parse(input);
      const result = await deps.knowledge.search({
        query: `${courseTitle} ${courseCode.toUpperCase()} harga`,
        audience: "public",
        limit: MAX_CATALOG_HITS,
      });
      if (!result.ok) return result;
      return ok(
        result.value
          .filter((hit) => hit.documentId === "kb-course-catalog" && publicEvidence(hit))
          .slice(0, MAX_CATALOG_HITS),
      );
    },
  };
}
