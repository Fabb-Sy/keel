import { randomUUID } from "node:crypto";
import { err, ok, type Result } from "@keel/core";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { Database } from "../client.js";
import { usageCounters } from "../schema/app.js";

/** Daily or monthly counters for free-tier quotas (ngrok requests, Langfuse units, LLM slices). */
export interface UsageCountersRepo {
  /** Adds `by` (default 1) and returns the new value. Creates the counter at 0 first. */
  increment(counter: string, period: string, by?: number): Promise<number>;
  get(counter: string, period: string): Promise<number>;
}

export function createUsageCountersRepo(deps: { db: Database }): UsageCountersRepo {
  const { db } = deps;
  return {
    async increment(counter, period, by = 1) {
      const [row] = await db
        .insert(usageCounters)
        .values({ counter, period, value: by })
        .onConflictDoUpdate({
          target: [usageCounters.counter, usageCounters.period],
          set: { value: sql`${usageCounters.value} + ${by}`, updatedAt: new Date() },
        })
        .returning({ value: usageCounters.value });
      return Number(row?.value ?? 0);
    },
    async get(counter, period) {
      const [row] = await db
        .select({ value: usageCounters.value })
        .from(usageCounters)
        .where(and(eq(usageCounters.counter, counter), eq(usageCounters.period, period)));
      return Number(row?.value ?? 0);
    },
  };
}

// --- Postgres budget store -------------------------------------------------------------------
// These types mirror `BudgetStore` in `@keel/llm` (packages/llm/src/budget.ts) structurally, so the
// store plugs into `createLlm({ budget })` without `@keel/db` depending on the LLM package.

export interface DailyCaps {
  requests: number;
  tokens: number;
}

export interface BudgetReservation {
  id: string;
  agent: string;
  day: string;
  requests: number;
  tokens: number;
}

export interface BudgetUsage {
  requests: number;
  tokens: number;
  costMicros: number;
}

export interface BudgetStatus {
  agent: string;
  day: string;
  caps: DailyCaps;
  used: BudgetUsage;
  reserved: { requests: number; tokens: number };
  softLimitReached: boolean;
  hardLimitReached: boolean;
}

export type BudgetExhausted = {
  kind: "budget_exhausted";
  agent: string;
  day: string;
  limit: "requests" | "tokens";
};

export interface PgBudgetStore {
  reserve(input: {
    agent: string;
    requests: number;
    tokens: number;
    /** Background work: refused once the soft limit is reached (RND 3.5). */
    lowPriority?: boolean;
  }): Promise<
    Result<{ reservation: BudgetReservation; softLimitReached: boolean }, BudgetExhausted>
  >;
  reconcile(reservation: BudgetReservation, actual: BudgetUsage): Promise<void>;
  status(agent: string): Promise<BudgetStatus>;
}

export interface PgBudgetPolicy {
  defaultCaps: DailyCaps;
  perAgent?: Readonly<Record<string, DailyCaps>>;
  /** Default 0.8. */
  softLimitRatio?: number;
  /** IANA zone whose midnight starts the budget day. Default `America/Los_Angeles` (Google's reset). */
  timeZone?: string;
}

const FIELDS = [
  "cost_micros",
  "requests",
  "reserved_requests",
  "reserved_tokens",
  "tokens",
] as const;
type Field = (typeof FIELDS)[number];
type Ledger = Record<Field, number>;

/** Counter name for one field of an agent's daily budget, for example `llm:support:requests`. */
export function budgetCounter(agent: string, field: Field): string {
  return `llm:${agent}:${field}`;
}

/** Marker row of an open reservation; deleting it is what makes `reconcile` idempotent. */
function reservationCounter(id: string): string {
  return `llm-rsv:${id}`;
}

function budgetDay(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

/**
 * Per-agent daily LLM budget over `app.usage_counters` (RND 3.5). One counter row per field and
 * day (`period` = budget day). `reserve` locks the agent's rows `FOR UPDATE` in name order, checks
 * the caps and adds the reservation in one transaction, so concurrent reservations from several
 * processes can never pass a cap together. `reconcile` deletes the reservation marker row first:
 * only the transaction that deleted it applies the usage, so a repeated reconcile does nothing.
 *
 * The per-call ledger (model, tokens, cost) lives in `app.cost_entries` and is written by the
 * composition root from the LLM `onCall` hook; these counters are the fast, atomic gate.
 *
 * A reservation that is never reconciled (the process died mid-call) keeps its share reserved
 * until the budget day ends. That fails safe: it can only make the budget stricter.
 */
export function createPgBudgetStore(deps: {
  db: Database;
  policy: PgBudgetPolicy;
  now?: () => Date;
}): PgBudgetStore {
  const { db, policy } = deps;
  const now = deps.now ?? (() => new Date());
  const softRatio = policy.softLimitRatio ?? 0.8;
  const timeZone = policy.timeZone ?? "America/Los_Angeles";
  const capsFor = (agent: string): DailyCaps =>
    policy.perAgent && Object.hasOwn(policy.perAgent, agent)
      ? (policy.perAgent[agent] ?? policy.defaultCaps)
      : policy.defaultCaps;

  type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];

  const lockLedger = async (tx: Tx, agent: string, day: string): Promise<Ledger> => {
    const names = FIELDS.map((field) => budgetCounter(agent, field));
    await tx
      .insert(usageCounters)
      .values(names.map((counter) => ({ counter, period: day, value: 0 })))
      .onConflictDoNothing();
    const rows = await tx
      .select({ counter: usageCounters.counter, value: usageCounters.value })
      .from(usageCounters)
      .where(and(eq(usageCounters.period, day), inArray(usageCounters.counter, names)))
      .orderBy(asc(usageCounters.counter))
      .for("update");
    return toLedger(agent, rows);
  };

  const add = async (tx: Tx, agent: string, day: string, delta: Partial<Ledger>) => {
    for (const field of FIELDS) {
      const by = delta[field];
      if (by === undefined || by === 0) continue;
      await tx
        .update(usageCounters)
        .set({ value: sql`${usageCounters.value} + ${by}`, updatedAt: new Date() })
        .where(
          and(
            eq(usageCounters.counter, budgetCounter(agent, field)),
            eq(usageCounters.period, day),
          ),
        );
    }
  };

  const isSoft = (ledger: Ledger, caps: DailyCaps) =>
    ledger.requests + ledger.reserved_requests >= caps.requests * softRatio ||
    ledger.tokens + ledger.reserved_tokens >= caps.tokens * softRatio;

  return {
    async reserve({ agent, requests, tokens, lowPriority }) {
      if (!isCount(requests) || requests < 1 || !isCount(tokens)) {
        throw new Error("invalid budget reservation");
      }
      const day = budgetDay(now(), timeZone);
      const caps = capsFor(agent);
      return db.transaction(async (tx) => {
        const ledger = await lockLedger(tx, agent, day);
        const usedRequests = ledger.requests + ledger.reserved_requests;
        const usedTokens = ledger.tokens + ledger.reserved_tokens;
        if (
          (lowPriority && usedRequests >= caps.requests * softRatio) ||
          usedRequests + requests > caps.requests
        ) {
          return err({ kind: "budget_exhausted", agent, day, limit: "requests" } as const);
        }
        if (
          (lowPriority && usedTokens >= caps.tokens * softRatio) ||
          usedTokens >= caps.tokens ||
          usedTokens + tokens > caps.tokens
        ) {
          return err({ kind: "budget_exhausted", agent, day, limit: "tokens" } as const);
        }
        const reservation: BudgetReservation = {
          id: randomUUID(),
          agent,
          day,
          requests,
          tokens,
        };
        await add(tx, agent, day, { reserved_requests: requests, reserved_tokens: tokens });
        await tx
          .insert(usageCounters)
          .values({ counter: reservationCounter(reservation.id), period: day, value: 1 });
        const after = {
          ...ledger,
          reserved_requests: ledger.reserved_requests + requests,
          reserved_tokens: ledger.reserved_tokens + tokens,
        };
        return ok({ reservation, softLimitReached: isSoft(after, caps) });
      });
    },

    async reconcile(reservation, actual) {
      if (![actual.requests, actual.tokens, actual.costMicros].every(isCount)) {
        throw new Error("invalid budget usage");
      }
      await db.transaction(async (tx) => {
        const marker = await tx
          .delete(usageCounters)
          .where(
            and(
              eq(usageCounters.counter, reservationCounter(reservation.id)),
              eq(usageCounters.period, reservation.day),
            ),
          )
          .returning({ counter: usageCounters.counter });
        if (marker.length === 0) return;
        await lockLedger(tx, reservation.agent, reservation.day);
        await add(tx, reservation.agent, reservation.day, {
          reserved_requests: -reservation.requests,
          reserved_tokens: -reservation.tokens,
          requests: actual.requests,
          tokens: actual.tokens,
          cost_micros: actual.costMicros,
        });
      });
    },

    async status(agent) {
      const day = budgetDay(now(), timeZone);
      const caps = capsFor(agent);
      const rows = await db
        .select({ counter: usageCounters.counter, value: usageCounters.value })
        .from(usageCounters)
        .where(
          and(
            eq(usageCounters.period, day),
            inArray(
              usageCounters.counter,
              FIELDS.map((field) => budgetCounter(agent, field)),
            ),
          ),
        );
      const ledger = toLedger(agent, rows);
      return {
        agent,
        day,
        caps,
        used: { requests: ledger.requests, tokens: ledger.tokens, costMicros: ledger.cost_micros },
        reserved: { requests: ledger.reserved_requests, tokens: ledger.reserved_tokens },
        softLimitReached: isSoft(ledger, caps),
        hardLimitReached:
          ledger.requests + ledger.reserved_requests >= caps.requests ||
          ledger.tokens + ledger.reserved_tokens >= caps.tokens,
      };
    },
  };
}

const isCount = (n: number) => Number.isSafeInteger(n) && n >= 0;

function toLedger(agent: string, rows: readonly { counter: string; value: number }[]): Ledger {
  const ledger: Ledger = {
    cost_micros: 0,
    requests: 0,
    reserved_requests: 0,
    reserved_tokens: 0,
    tokens: 0,
  };
  for (const field of FIELDS) {
    const row = rows.find((candidate) => candidate.counter === budgetCounter(agent, field));
    ledger[field] = Number(row?.value ?? 0);
  }
  return ledger;
}
