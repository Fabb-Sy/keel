import type { Database } from "@keel/db";
import type { SeedInput } from "./seed/config.js";
import { loadSeedInput } from "./seed/config.js";
import { type CohortSummary, generateCohort } from "./seed/generate.js";
import { type WriteReport, writeCohort } from "./seed/write.js";

export interface RunSeedOptions {
  db: Database;
  /** Directory with `cohort.config.json`, `courses.json` and `session-templates.json`. */
  dir?: string;
  /** Already parsed input (fixtures). Takes precedence over `dir`. */
  input?: SeedInput;
  /** Overrides the config `reference_date` (YYYY-MM-DD). */
  referenceDate?: string;
  /** Remove previously seeded rows the current seed no longer defines. */
  prune?: boolean;
}

export interface SeedReport {
  referenceDate: string;
  tables: WriteReport;
  summary: CohortSummary;
}

/**
 * Generates the synthetic Demo Academy cohort and upserts it into the `sis` schema (plus
 * `app.suppressions` for opted-out contacts). Deterministic and idempotent: the second run with
 * the same input reports zero inserted and zero updated rows.
 */
export async function runSeed(options: RunSeedOptions): Promise<SeedReport> {
  const input = options.input ?? (options.dir ? await loadSeedInput(options.dir) : undefined);
  if (!input) throw new Error("runSeed needs either `input` or `dir`");
  const cohort = generateCohort(
    input,
    options.referenceDate === undefined ? {} : { referenceDate: options.referenceDate },
  );
  const tables = await writeCohort(options.db, cohort.rows, { prune: options.prune ?? false });
  return { referenceDate: cohort.referenceDate, tables, summary: cohort.summary };
}
