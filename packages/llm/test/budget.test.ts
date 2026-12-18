import { describe, expect, it } from "vitest";
import { budgetDay, createInMemoryBudgetStore, createLlm, llmConfigFromEnv } from "../src/index.js";
import {
  apiError,
  baseConfig,
  FALLBACK,
  fakeClock,
  mockModel,
  objectInput,
  PRIMARY,
  resolver,
  textResult,
} from "./helpers.js";

describe("in-memory budget store", () => {
  it("reserves the worst case, then reconciles the actual usage", async () => {
    const store = createInMemoryBudgetStore({
      clock: fakeClock(),
      policy: { defaultCaps: { requests: 10, tokens: 10_000 } },
    });

    const reserved = await store.reserve({ agent: "support", requests: 1, tokens: 2_000 });
    if (!reserved.ok) throw new Error("expected a reservation");
    expect(await store.status("support")).toMatchObject({
      used: { requests: 0, tokens: 0, costMicros: 0 },
      reserved: { requests: 1, tokens: 2_000 },
    });

    await store.reconcile(reserved.value.reservation, { requests: 1, tokens: 300, costMicros: 12 });
    expect(await store.status("support")).toMatchObject({
      used: { requests: 1, tokens: 300, costMicros: 12 },
      reserved: { requests: 0, tokens: 0 },
    });

    // Reconciling twice is a no-op.
    await store.reconcile(reserved.value.reservation, { requests: 1, tokens: 300, costMicros: 12 });
    expect((await store.status("support")).used.tokens).toBe(300);
  });

  it("flags the 80% soft limit and hard-stops at 100%", async () => {
    const store = createInMemoryBudgetStore({
      clock: fakeClock(),
      policy: { defaultCaps: { requests: 5, tokens: 1_000_000 } },
    });
    const flags: boolean[] = [];
    for (let i = 0; i < 5; i++) {
      const result = await store.reserve({ agent: "support", requests: 1, tokens: 10 });
      if (!result.ok) throw new Error("unexpected budget_exhausted");
      flags.push(result.value.softLimitReached);
    }
    expect(flags).toEqual([false, false, false, true, true]);
    expect(await store.status("support")).toMatchObject({
      softLimitReached: true,
      hardLimitReached: true,
    });

    const refused = await store.reserve({ agent: "support", requests: 1, tokens: 10 });
    expect(refused).toMatchObject({
      ok: false,
      error: { kind: "budget_exhausted", limit: "requests" },
    });
  });

  it("enforces the token cap and keeps agents separate", async () => {
    const store = createInMemoryBudgetStore({
      clock: fakeClock(),
      policy: {
        defaultCaps: { requests: 100, tokens: 1_000 },
        perAgent: { retention: { requests: 100, tokens: 100 } },
      },
    });
    expect(await store.reserve({ agent: "retention", requests: 1, tokens: 101 })).toMatchObject({
      ok: false,
      error: { limit: "tokens" },
    });
    expect((await store.reserve({ agent: "support", requests: 1, tokens: 101 })).ok).toBe(true);
  });

  it("starts a new budget day at midnight Pacific", async () => {
    const clock = fakeClock("2026-12-17T07:59:00Z"); // 23:59 on 16 Dec in Los Angeles
    const store = createInMemoryBudgetStore({
      clock,
      policy: { defaultCaps: { requests: 1, tokens: 1_000 } },
    });
    expect((await store.reserve({ agent: "support", requests: 1, tokens: 1 })).ok).toBe(true);
    expect((await store.reserve({ agent: "support", requests: 1, tokens: 1 })).ok).toBe(false);

    clock.advance(60_000); // 00:00 on 17 Dec in Los Angeles
    expect(budgetDay(clock.now(), "America/Los_Angeles")).toBe("2026-12-17");
    expect((await store.reserve({ agent: "support", requests: 1, tokens: 1 })).ok).toBe(true);
  });
});

describe("budgets inside createLlm", () => {
  it("returns budget_exhausted at the hard stop without calling the model", async () => {
    const primary = mockModel("test-primary", async () => textResult('{"answer":"x"}'));
    const llm = createLlm({
      config: baseConfig({ budgets: { defaultCaps: { requests: 1, tokens: 1_000_000 } } }),
      models: resolver({ [PRIMARY]: primary }),
    });

    expect((await llm.generateObject(objectInput())).ok).toBe(true);
    expect(await llm.generateObject(objectInput())).toEqual({
      ok: false,
      error: { kind: "budget_exhausted" },
    });
    expect(primary.doGenerateCalls).toHaveLength(1);
  });

  it("reconciles the reservation down to the reported tokens", async () => {
    const primary = mockModel("test-primary", async () => textResult('{"answer":"x"}'));
    const llm = createLlm({ config: baseConfig(), models: resolver({ [PRIMARY]: primary }) });

    await llm.generateObject(objectInput());

    expect(await llm.budget.status("support")).toMatchObject({
      used: { requests: 1, tokens: 120 },
      reserved: { requests: 0, tokens: 0 },
    });
  });

  it("refuses a call whose worst case exceeds the token cap", async () => {
    const primary = mockModel("test-primary", async () => textResult('{"answer":"x"}'));
    const llm = createLlm({
      // maxOutputTokens alone (1024) is above the cap.
      config: baseConfig({ budgets: { defaultCaps: { requests: 10, tokens: 500 } } }),
      models: resolver({ [PRIMARY]: primary }),
    });
    expect(await llm.generateObject(objectInput())).toEqual({
      ok: false,
      error: { kind: "budget_exhausted" },
    });
    expect(primary.doGenerateCalls).toHaveLength(0);
  });
});

it("isolates web traffic by channel even when the same agent serves messaging", async () => {
  const { llm: config } = llmConfigFromEnv({
    LLM_DEFAULT_MODEL: PRIMARY,
    LLM_FALLBACK_MODEL: FALLBACK,
    LLM_DAILY_REQUEST_BUDGET: 20,
    LLM_EMBEDDING_MODEL: "test-embed",
    LLM_EMBEDDING_DIMENSIONS: 768,
    PRIVACY_DATA_CLASS: "synthetic",
    LLM_ALLOW_TRAINING_PROVIDERS: true,
  });
  const primary = mockModel("test-primary", async () => textResult('{"answer":"yes"}'));
  const fallback = mockModel("test-fallback", async () => textResult('{"answer":"backup"}'));
  const llm = createLlm({ config, models: resolver({ [PRIMARY]: primary, [FALLBACK]: fallback }) });
  const web = llm.forChannel("web");
  const results = await Promise.all(
    Array.from({ length: 14 }, () => web.generateObject(objectInput())),
  );
  expect(results.filter((r) => r.ok)).toHaveLength(7);
  expect(results.filter((r) => !r.ok && r.error.kind === "budget_exhausted")).toHaveLength(7);
  expect(await llm.budget.status("web")).toMatchObject({
    used: { requests: 7 },
    hardLimitReached: true,
  });
  expect((await llm.forChannel("telegram").generateObject(objectInput())).ok).toBe(true);
  expect(await llm.budget.status("messaging")).toMatchObject({
    used: { requests: 1 },
    caps: { requests: 8 },
  });
  expect(fallback.doGenerateCalls).toHaveLength(0);
});
it("never escalates web chat to the overflow route", async () => {
  const primary = mockModel("test-primary", async () => {
    throw apiError(429);
  });
  const fallback = mockModel("test-fallback", async () => textResult('{"answer":"backup"}'));
  const llm = createLlm({
    config: baseConfig(),
    models: resolver({ [PRIMARY]: primary, [FALLBACK]: fallback }),
  });
  await expect(llm.forChannel("web").generateObject(objectInput())).rejects.toThrow(/rate_limited/);
  expect(fallback.doGenerateCalls).toHaveLength(0);
});
it("pauses low-priority work once the 80 percent flag is raised", async () => {
  const flags: boolean[] = [];
  const primary = mockModel("test-primary", async () => textResult('{"answer":"yes"}'));
  const llm = createLlm({
    config: baseConfig({ budgets: { defaultCaps: { requests: 5, tokens: 100000 } } }),
    models: resolver({ [PRIMARY]: primary }),
    onCall: (r) => flags.push(r.softLimitReached),
  });
  for (let i = 0; i < 4; i++)
    expect((await llm.generateObject(objectInput("retention"))).ok).toBe(true);
  expect(await llm.generateObject(objectInput("retention"))).toMatchObject({
    error: { kind: "budget_exhausted" },
  });
  expect(flags).toEqual([false, false, false, true]);
});
it.each(["repair", "fallback"])("charges each actual request once during %s", async (mode) => {
  let calls = 0;
  const primary = mockModel("test-primary", async () => {
    if (mode === "fallback") throw apiError(503);
    return textResult(++calls === 1 ? "broken" : '{"answer":"repaired"}');
  });
  const fallback = mockModel("test-fallback", async () => textResult('{"answer":"backup"}'));
  const price = { inputUsdPerMillion: 1, outputUsdPerMillion: 2 };
  const llm = createLlm({
    config: baseConfig({ prices: { [PRIMARY]: price, [FALLBACK]: price } }),
    models: resolver({ [PRIMARY]: primary, [FALLBACK]: fallback }),
  });
  const result = await llm.generateObject(objectInput());
  const replies = mode === "repair" ? 2 : 1;
  expect(result.ok && result.value.usage).toEqual({
    inputTokens: 100 * replies,
    outputTokens: 20 * replies,
    costMicros: 140 * replies,
  });
  expect(await llm.budget.status("support")).toMatchObject({
    used: { requests: 2, tokens: 120 * replies, costMicros: 140 * replies },
    reserved: { requests: 0, tokens: 0 },
  });
});
