import { type Clock, err, ok, type Result } from "@keel/core";
import type { DailyCaps } from "./config.js";

/** Worst-case usage held for one model attempt until it is reconciled with the actual usage. */
export interface BudgetReservation {
  id: string;
  agent: string;
  /** Budget day (`YYYY-MM-DD` in the budget time zone) the reservation counts against. */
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
  /** At or above the soft limit (default 80%) on requests or tokens: pause low-priority work, alert staff. */
  softLimitReached: boolean;
  /** At 100% on requests or tokens: further reservations are refused. */
  hardLimitReached: boolean;
}

export type BudgetExhausted = {
  kind: "budget_exhausted";
  agent: string;
  day: string;
  limit: "requests" | "tokens";
};

/**
 * Per-agent daily budget. Callers reserve the worst case before a call, then reconcile the actual
 * usage (which releases the remainder). In memory for now; a Postgres store against
 * `app.cost_entries` will implement the same interface.
 */
export interface BudgetStore {
  reserve(input: {
    agent: string;
    requests: number;
    tokens: number;
    lowPriority?: boolean;
  }): Promise<
    Result<{ reservation: BudgetReservation; softLimitReached: boolean }, BudgetExhausted>
  >;
  /** Idempotent: reconciling an unknown or already reconciled reservation does nothing. */
  reconcile(reservation: BudgetReservation, actual: BudgetUsage): Promise<void>;
  status(agent: string): Promise<BudgetStatus>;
}

export interface BudgetPolicy {
  defaultCaps: DailyCaps;
  perAgent?: Readonly<Record<string, DailyCaps>>;
  /** Share of a cap that sets `softLimitReached`. Default 0.8. */
  softLimitRatio?: number;
  /** IANA zone whose midnight starts the budget day. Default `America/Los_Angeles`. */
  timeZone?: string;
}

/** `YYYY-MM-DD` of `date` in `timeZone`. */
export function budgetDay(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

interface Ledger {
  used: BudgetUsage;
  reserved: { requests: number; tokens: number };
}

export function createInMemoryBudgetStore(deps: {
  clock: Clock;
  policy: BudgetPolicy;
}): BudgetStore {
  const { policy } = deps;
  const softRatio = policy.softLimitRatio ?? 0.8;
  const timeZone = policy.timeZone ?? "America/Los_Angeles";
  const ledgers = new Map<string, Ledger>();
  const open = new Map<string, BudgetReservation>();
  let sequence = 0;

  const capsFor = (agent: string): DailyCaps =>
    policy.perAgent && Object.hasOwn(policy.perAgent, agent)
      ? (policy.perAgent[agent] ?? policy.defaultCaps)
      : policy.defaultCaps;
  const ledger = (agent: string, day: string): Ledger => {
    const key = `${agent}\u0000${day}`;
    let current = ledgers.get(key);
    if (!current) {
      current = {
        used: { requests: 0, tokens: 0, costMicros: 0 },
        reserved: { requests: 0, tokens: 0 },
      };
      ledgers.set(key, current);
    }
    return current;
  };
  const committed = (current: Ledger) => ({
    requests: current.used.requests + current.reserved.requests,
    tokens: current.used.tokens + current.reserved.tokens,
  });
  const soft = (current: Ledger, caps: DailyCaps) => {
    const total = committed(current);
    return total.requests >= caps.requests * softRatio || total.tokens >= caps.tokens * softRatio;
  };

  return {
    async reserve({ agent, requests, tokens, lowPriority }) {
      if (
        !Number.isSafeInteger(requests) ||
        requests < 1 ||
        !Number.isSafeInteger(tokens) ||
        tokens < 0
      ) {
        throw new Error("invalid budget reservation");
      }
      const day = budgetDay(deps.clock.now(), timeZone);
      const caps = capsFor(agent);
      const current = ledger(agent, day);
      const total = committed(current);
      if (
        (lowPriority && total.requests >= caps.requests * softRatio) ||
        total.requests + requests > caps.requests
      ) {
        return err({ kind: "budget_exhausted", agent, day, limit: "requests" });
      }
      if (
        (lowPriority && total.tokens >= caps.tokens * softRatio) ||
        total.tokens >= caps.tokens ||
        total.tokens + tokens > caps.tokens
      ) {
        return err({ kind: "budget_exhausted", agent, day, limit: "tokens" });
      }
      sequence += 1;
      const reservation: BudgetReservation = {
        id: `rsv-${sequence}`,
        agent,
        day,
        requests,
        tokens,
      };
      current.reserved.requests += requests;
      current.reserved.tokens += tokens;
      open.set(reservation.id, { ...reservation });
      return ok({ reservation, softLimitReached: soft(current, caps) });
    },

    async reconcile(reservation, actual) {
      const held = open.get(reservation.id);
      if (!held) return;
      if (
        ![actual.requests, actual.tokens, actual.costMicros].every(
          (n) => Number.isSafeInteger(n) && n >= 0,
        )
      )
        throw new Error("invalid budget usage");
      open.delete(reservation.id);
      const current = ledger(held.agent, held.day);
      current.reserved.requests -= held.requests;
      current.reserved.tokens -= held.tokens;
      current.used.requests += actual.requests;
      current.used.tokens += actual.tokens;
      current.used.costMicros += actual.costMicros;
    },

    async status(agent) {
      const day = budgetDay(deps.clock.now(), timeZone);
      const caps = capsFor(agent);
      const current = ledger(agent, day);
      const total = committed(current);
      return {
        agent,
        day,
        caps: { ...caps },
        used: { ...current.used },
        reserved: { ...current.reserved },
        softLimitReached: soft(current, caps),
        hardLimitReached: total.requests >= caps.requests || total.tokens >= caps.tokens,
      };
    },
  };
}
