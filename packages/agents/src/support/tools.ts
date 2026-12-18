import {
  err,
  type KnowledgeError,
  type KnowledgeHit,
  type KnowledgePort,
  ok,
  type Result,
  type StudentId,
} from "@keel/core";
import { z } from "zod";
import { publicEvidence } from "../shared/evidence.js";
import type {
  ScheduledSession,
  StudentDirectory,
  StudentLookupError,
} from "../student-directory.js";

/** RND 3.10: at most 5 cited excerpts. */
export const MAX_KB_HITS = 5;
export const SCHEDULE_LIMIT = 5;

export const searchKnowledgeInput = z.object({ query: z.string().trim().min(1).max(500) });

export type ScheduleError = StudentLookupError | { kind: "unbound" };

export interface SupportTools {
  /** Public-audience search only: the support agent can never read staff documents. */
  searchKnowledge(
    input: z.input<typeof searchKnowledgeInput>,
  ): Promise<Result<KnowledgeHit[], KnowledgeError>>;
  /**
   * The schedule of the student bound to this chat. It takes no student argument: the scope is
   * fixed when the tools are created, so neither the user nor the model can widen it.
   */
  getMySchedule(): Promise<Result<ScheduledSession[], ScheduleError>>;
}

export function createSupportTools(deps: {
  knowledge: KnowledgePort;
  students: StudentDirectory;
  boundStudentId: StudentId | null;
  now: Date;
  minScore: number;
}): SupportTools {
  return {
    async searchKnowledge(input) {
      const { query } = searchKnowledgeInput.parse(input);
      const result = await deps.knowledge.search({ query, audience: "public", limit: MAX_KB_HITS });
      if (!result.ok) return result;
      const hits = result.value.filter(publicEvidence);
      if (result.value.length > 0 && hits.length === 0) return err({ kind: "not_found" });
      return ok(
        hits.filter((hit) => hit.score > 0 && hit.score >= deps.minScore).slice(0, MAX_KB_HITS),
      );
    },
    async getMySchedule() {
      if (deps.boundStudentId === null) return err({ kind: "unbound" });
      return deps.students.listUpcomingSessions({
        studentId: deps.boundStudentId,
        from: deps.now,
        limit: SCHEDULE_LIMIT,
      });
    },
  };
}
