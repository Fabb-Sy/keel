import { startTestPostgres, type TestPostgres } from "@keel/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type DbClient } from "../../src/client.js";
import { runMigrations, sourceMigrationsFolder } from "../../src/migrate.js";
import { createCostEntriesRepo } from "../../src/repos/cost-entries.js";
import { createPgBudgetStore, createUsageCountersRepo } from "../../src/repos/usage-counters.js";

describe("usage counters, budget store and cost ledger against real Postgres", () => {
  let pg: TestPostgres;
  let client: DbClient;
  // 08:00 UTC on 18 Dec is midnight on 18 Dec in Los Angeles: budget day 2026-12-18.
  const fixedNow = new Date("2026-12-18T09:00:00Z");

  beforeAll(async () => {
    pg = await startTestPostgres();
    await runMigrations(pg.url, sourceMigrationsFolder);
    client = createDb(pg.url, { max: 8 });
  }, 180_000);

  afterAll(async () => {
    await client?.close();
    await pg?.stop();
  }, 60_000);

  it("increments counters atomically", async () => {
    const counters = createUsageCountersRepo({ db: client.db });
    await Promise.all(
      Array.from({ length: 10 }, () => counters.increment("ngrok:requests", "2026-12")),
    );
    expect(await counters.get("ngrok:requests", "2026-12")).toBe(10);
    expect(await counters.increment("ngrok:requests", "2026-12", 5)).toBe(15);
    expect(await counters.get("missing", "2026-12")).toBe(0);
  });

  it("stops at the hard limit and reports the soft limit", async () => {
    const store = createPgBudgetStore({
      db: client.db,
      policy: { defaultCaps: { requests: 5, tokens: 10_000 } },
      now: () => fixedNow,
    });
    const reservations = [];
    for (let i = 0; i < 5; i += 1) {
      const result = await store.reserve({ agent: "hard-stop", requests: 1, tokens: 100 });
      expect(result.ok).toBe(true);
      if (result.ok) reservations.push(result.value);
    }
    expect(reservations[2]?.softLimitReached).toBe(false);
    expect(reservations[3]?.softLimitReached).toBe(true);
    expect(reservations[0]?.reservation.day).toBe("2026-12-18");

    const refused = await store.reserve({ agent: "hard-stop", requests: 1, tokens: 100 });
    expect(refused).toEqual({
      ok: false,
      error: { kind: "budget_exhausted", agent: "hard-stop", day: "2026-12-18", limit: "requests" },
    });
    const status = await store.status("hard-stop");
    expect(status.hardLimitReached).toBe(true);
    expect(status.reserved).toEqual({ requests: 5, tokens: 500 });
  });

  it("refuses on tokens before requests run out", async () => {
    const store = createPgBudgetStore({
      db: client.db,
      policy: { defaultCaps: { requests: 100, tokens: 1000 }, perAgent: {} },
      now: () => fixedNow,
    });
    const result = await store.reserve({ agent: "token-cap", requests: 1, tokens: 1001 });
    expect(!result.ok && result.error.limit).toBe("tokens");
  });

  it("refuses low-priority work at the soft limit while normal work continues", async () => {
    const store = createPgBudgetStore({
      db: client.db,
      policy: { defaultCaps: { requests: 10, tokens: 1_000_000 } },
      now: () => fixedNow,
    });
    for (let i = 0; i < 8; i += 1) {
      expect((await store.reserve({ agent: "soft", requests: 1, tokens: 1 })).ok).toBe(true);
    }
    const background = await store.reserve({
      agent: "soft",
      requests: 1,
      tokens: 1,
      lowPriority: true,
    });
    expect(!background.ok && background.error.limit).toBe("requests");
    expect((await store.reserve({ agent: "soft", requests: 1, tokens: 1 })).ok).toBe(true);
    await expect(store.reserve({ agent: "soft", requests: 0, tokens: 1 })).rejects.toThrow(
      "invalid budget reservation",
    );
  });

  it("never lets concurrent reservations pass the cap together", async () => {
    const store = createPgBudgetStore({
      db: client.db,
      policy: { defaultCaps: { requests: 7, tokens: 1_000_000 } },
      now: () => fixedNow,
    });
    const results = await Promise.all(
      Array.from({ length: 20 }, () => store.reserve({ agent: "race", requests: 1, tokens: 10 })),
    );
    expect(results.filter((result) => result.ok)).toHaveLength(7);
    expect((await store.status("race")).reserved.requests).toBe(7);
  });

  it("reconciles once: releases the reservation and records actual usage", async () => {
    const store = createPgBudgetStore({
      db: client.db,
      policy: { defaultCaps: { requests: 3, tokens: 10_000 } },
      now: () => fixedNow,
    });
    const reserved = await store.reserve({ agent: "reconcile", requests: 1, tokens: 4000 });
    if (!reserved.ok) throw new Error("expected a reservation");
    const actual = { requests: 1, tokens: 1200, costMicros: 42 };
    await Promise.all(
      Array.from({ length: 6 }, () => store.reconcile(reserved.value.reservation, actual)),
    );
    const status = await store.status("reconcile");
    expect(status.used).toEqual({ requests: 1, tokens: 1200, costMicros: 42 });
    expect(status.reserved).toEqual({ requests: 0, tokens: 0 });
  });

  it.each([
    ["Asia/Jakarta", "2026-06-01T17:00:00Z"],
    ["America/Los_Angeles", "2026-06-02T07:00:00Z"],
  ])(
    "resets at midnight in %s and settles prior reservations on their original day",
    async (timeZone, midnight) => {
      let now = new Date(Date.parse(midnight) - 1);
      const store = createPgBudgetStore({
        db: client.db,
        policy: { timeZone, defaultCaps: { requests: 1, tokens: 10 } },
        now: () => now,
      });
      const result = await store.reserve({ agent: timeZone, requests: 1, tokens: 5 });
      if (!result.ok) throw new Error("reservation expected");
      expect(result.value.reservation.day).toBe("2026-06-01");
      now = new Date(midnight);
      await store.reconcile(result.value.reservation, { requests: 1, tokens: 3, costMicros: 0 });
      expect(await store.status(timeZone)).toMatchObject({
        day: "2026-06-02",
        reserved: { requests: 0 },
        used: { requests: 0 },
      });
      now = new Date(now.getTime() - 1);
      expect(await store.status(timeZone)).toMatchObject({
        used: { requests: 1, tokens: 3 },
        reserved: { requests: 0 },
      });
    },
  );

  it("keeps budget days apart", async () => {
    let now = fixedNow;
    const store = createPgBudgetStore({
      db: client.db,
      policy: { defaultCaps: { requests: 1, tokens: 10_000 } },
      now: () => now,
    });
    expect((await store.reserve({ agent: "daily", requests: 1, tokens: 1 })).ok).toBe(true);
    expect((await store.reserve({ agent: "daily", requests: 1, tokens: 1 })).ok).toBe(false);
    now = new Date("2026-12-19T09:00:00Z");
    expect((await store.reserve({ agent: "daily", requests: 1, tokens: 1 })).ok).toBe(true);
  });

  it("records cost entries and sums them per agent and window", async () => {
    const costs = createCostEntriesRepo({ db: client.db });
    const at = new Date("2026-12-18T10:00:00Z");
    const input = {
      prompt: "synthetic private content",
      agent: "support",
      provider: "google",
      model: "test-model",
      purpose: "generateObject",
      outcome: "ok",
      inputTokens: 100,
      outputTokens: 20,
      costMicros: 5,
      occurredAt: at,
    };
    await costs.record(input);
    expect(JSON.stringify(await client.sql`select * from app.cost_entries`)).not.toContain(
      input.prompt,
    );
    await costs.record({
      agent: "retention",
      provider: "google",
      model: "test-model",
      purpose: "generateObject",
      outcome: "ok",
      inputTokens: 7,
      occurredAt: at,
    });
    const window = { from: new Date("2026-12-18T00:00:00Z"), to: new Date("2026-12-19T00:00:00Z") };
    expect(await costs.totals({ ...window, agent: "support" })).toEqual({
      calls: 1,
      inputTokens: 100,
      outputTokens: 20,
      costMicros: 5,
    });
    expect((await costs.totals(window)).calls).toBe(2);
  });
});
