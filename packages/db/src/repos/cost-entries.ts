import { and, eq, gte, lt, sql } from "drizzle-orm";
import type { Database } from "../client.js";
import { costEntries } from "../schema/app.js";

/** One LLM or embedding call in the cost ledger. Never carries prompts or message bodies. */
export interface CostEntryInput {
  agent: string;
  provider: string;
  model: string;
  /** `generateObject`, `embed`, ... */
  purpose: string;
  /** `ok`, `transient_error`, `budget_exhausted`, ... */
  outcome: string;
  promptVersion?: string | null;
  budgetSlice?: string | null;
  inputTokens?: number;
  outputTokens?: number;
  costMicros?: number;
  latencyMs?: number | null;
  workflowId?: string | null;
  traceId?: string | null;
  occurredAt?: Date;
}

export interface CostTotals {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  costMicros: number;
}

export interface CostEntriesRepo {
  record(entry: CostEntryInput): Promise<void>;
  /** Totals for `[from, to)`, optionally for one agent. */
  totals(input: { from: Date; to: Date; agent?: string }): Promise<CostTotals>;
}

export function createCostEntriesRepo(deps: { db: Database }): CostEntriesRepo {
  const { db } = deps;
  return {
    async record(entry) {
      await db.insert(costEntries).values({
        agent: entry.agent,
        provider: entry.provider,
        model: entry.model,
        purpose: entry.purpose,
        outcome: entry.outcome,
        promptVersion: entry.promptVersion ?? null,
        budgetSlice: entry.budgetSlice ?? null,
        inputTokens: entry.inputTokens ?? 0,
        outputTokens: entry.outputTokens ?? 0,
        costMicros: entry.costMicros ?? 0,
        latencyMs: entry.latencyMs ?? null,
        workflowId: entry.workflowId ?? null,
        traceId: entry.traceId ?? null,
        ...(entry.occurredAt ? { occurredAt: entry.occurredAt } : {}),
      });
    },

    async totals({ from, to, agent }) {
      const [row] = await db
        .select({
          calls: sql<string>`count(*)`,
          inputTokens: sql<string>`coalesce(sum(${costEntries.inputTokens}), 0)`,
          outputTokens: sql<string>`coalesce(sum(${costEntries.outputTokens}), 0)`,
          costMicros: sql<string>`coalesce(sum(${costEntries.costMicros}), 0)`,
        })
        .from(costEntries)
        .where(
          and(
            gte(costEntries.occurredAt, from),
            lt(costEntries.occurredAt, to),
            agent === undefined ? undefined : eq(costEntries.agent, agent),
          ),
        );
      return {
        calls: Number(row?.calls ?? 0),
        inputTokens: Number(row?.inputTokens ?? 0),
        outputTokens: Number(row?.outputTokens ?? 0),
        costMicros: Number(row?.costMicros ?? 0),
      };
    },
  };
}
