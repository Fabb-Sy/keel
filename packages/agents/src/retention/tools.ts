import type { Result, StudentId } from "@keel/core";
import type {
  RetentionRecord,
  StudentDirectory,
  StudentLookupError,
} from "../student-directory.js";

export interface RetentionTools {
  /** The SIS record of the one candidate this run was started for. */
  getCandidateRecord(): Promise<Result<RetentionRecord, StudentLookupError>>;
}

/** Scoped to one student when created; the model never chooses whose data is read. */
export function createRetentionTools(deps: {
  students: StudentDirectory;
  studentId: StudentId;
  now: Date;
}): RetentionTools {
  return {
    getCandidateRecord: () =>
      deps.students.getRetentionRecord({ studentId: deps.studentId, asOf: deps.now }),
  };
}
