import { isRetryableError, RetryableError } from "@keel/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLlm, type LlmCallRecord, MAX_MODEL_ATTEMPTS } from "../src/index.js";
import {
  apiError,
  baseConfig,
  connectionRefused,
  FALLBACK,
  fakeClock,
  hang,
  lastUserText,
  mockModel,
  objectInput,
  PRIMARY,
  resolver,
  textResult,
} from "./helpers.js";

describe("generateObject routing", () => {
  it("returns the parsed object, usage and served route", async () => {
    const primary = mockModel("test-primary", async () =>
      textResult('{"answer":"Monday"}', { modelId: "test-primary" }),
    );
    const records: LlmCallRecord[] = [];
    const llm = createLlm({
      config: baseConfig({
        prices: { [PRIMARY]: { inputUsdPerMillion: 0.1, outputUsdPerMillion: 0.4 } },
      }),
      models: resolver({ [PRIMARY]: primary }),
      onCall: (record) => records.push(record),
    });

    const result = await llm.generateObject(objectInput());

    expect(result).toEqual({
      ok: true,
      value: {
        object: { answer: "Monday" },
        model: PRIMARY,
        // 100 x 0.1 + 20 x 0.4 = 18 micro-USD
        usage: { inputTokens: 100, outputTokens: 20, costMicros: 18 },
      },
    });
    expect(primary.doGenerateCalls).toHaveLength(1);
    expect(primary.doGenerateCalls[0]?.responseFormat).toMatchObject({
      type: "json",
      name: "answer",
    });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      agent: "support",
      promptVersion: "support@1",
      traceId: "trace-1",
      route: "primary",
      requestedModel: PRIMARY,
      servedModel: "test-primary",
      modelMismatch: false,
      outcome: "ok",
      costMicros: 18,
    });
  });

  it("falls back once on a 5xx from the primary", async () => {
    const primary = mockModel("test-primary", async () => {
      throw apiError(503);
    });
    const fallback = mockModel("test-fallback", async () =>
      textResult('{"answer":"from fallback"}'),
    );
    const llm = createLlm({
      config: baseConfig(),
      models: resolver({ [PRIMARY]: primary, [FALLBACK]: fallback }),
    });

    const result = await llm.generateObject(objectInput());

    expect(result.ok && result.value).toMatchObject({
      object: { answer: "from fallback" },
      model: FALLBACK,
    });
    // SDK retries are off: exactly one call reached each provider.
    expect(primary.doGenerateCalls).toHaveLength(1);
    expect(fallback.doGenerateCalls).toHaveLength(1);
  });

  it("falls back on connection refused", async () => {
    const primary = mockModel("test-primary", async () => {
      throw connectionRefused();
    });
    const fallback = mockModel("test-fallback", async () => textResult('{"answer":"ok"}'));
    const llm = createLlm({
      config: baseConfig(),
      models: resolver({ [PRIMARY]: primary, [FALLBACK]: fallback }),
    });

    const result = await llm.generateObject(objectInput());

    expect(result.ok).toBe(true);
    expect(fallback.doGenerateCalls).toHaveLength(1);
    expect(await llm.budget.status("support")).toMatchObject({
      used: { requests: 1, tokens: 120 },
      reserved: { requests: 0, tokens: 0 },
    });
  });

  it("does not fall back on a refusal", async () => {
    const primary = mockModel("test-primary", async () =>
      textResult("", { finish: "content-filter" }),
    );
    const fallback = mockModel("test-fallback", async () =>
      textResult('{"answer":"should not run"}'),
    );
    const llm = createLlm({
      config: baseConfig(),
      models: resolver({ [PRIMARY]: primary, [FALLBACK]: fallback }),
    });

    const result = await llm.generateObject(objectInput());

    expect(result).toMatchObject({ ok: false, error: { kind: "refused" } });
    expect(fallback.doGenerateCalls).toHaveLength(0);
  });

  it("returns context_too_long without falling back", async () => {
    const primary = mockModel("test-primary", async () => {
      throw apiError(
        400,
        undefined,
        "The input token count exceeds the maximum number of tokens allowed",
      );
    });
    const fallback = mockModel("test-fallback", async () => textResult('{"answer":"x"}'));
    const llm = createLlm({
      config: baseConfig(),
      models: resolver({ [PRIMARY]: primary, [FALLBACK]: fallback }),
    });

    expect(await llm.generateObject(objectInput())).toEqual({
      ok: false,
      error: { kind: "context_too_long" },
    });
    expect(fallback.doGenerateCalls).toHaveLength(0);
  });

  it("throws RetryableError with retryAfterMs when both routes are rate limited", async () => {
    const primary = mockModel("test-primary", async () => {
      throw apiError(429);
    });
    const fallback = mockModel("test-fallback", async () => {
      throw apiError(429, { "retry-after": "7" });
    });
    const llm = createLlm({
      config: baseConfig(),
      clock: fakeClock(),
      models: resolver({ [PRIMARY]: primary, [FALLBACK]: fallback }),
    });

    const error = await llm.generateObject(objectInput()).catch((thrown: unknown) => thrown);

    expect(isRetryableError(error)).toBe(true);
    expect((error as RetryableError).retryAfterMs).toBe(7000);
  });

  it("retries the only route once, then throws RetryableError", async () => {
    const primary = mockModel("test-primary", async () => {
      throw apiError(500);
    });
    const llm = createLlm({
      config: baseConfig({ routes: { primary: PRIMARY } }),
      models: resolver({ [PRIMARY]: primary }),
    });

    await expect(llm.generateObject(objectInput())).rejects.toBeInstanceOf(RetryableError);
    expect(primary.doGenerateCalls).toHaveLength(MAX_MODEL_ATTEMPTS);
  });

  it("recovers from one transient failure on the only route", async () => {
    let calls = 0;
    const primary = mockModel("test-primary", async () => {
      calls++;
      if (calls === 1) throw apiError(503);
      return textResult('{"answer":"yes"}');
    });
    const llm = createLlm({
      config: baseConfig({ routes: { primary: PRIMARY } }),
      models: resolver({ [PRIMARY]: primary }),
    });

    expect(await llm.generateObject(objectInput())).toMatchObject({ ok: true });
    expect(primary.doGenerateCalls).toHaveLength(2);
  });

  it("does not repeat a timed-out attempt on the only route", async () => {
    const primary = mockModel("test-primary", async () => {
      throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
    });
    const llm = createLlm({
      config: baseConfig({ routes: { primary: PRIMARY } }),
      models: resolver({ [PRIMARY]: primary }),
    });

    await expect(llm.generateObject(objectInput())).rejects.toBeInstanceOf(RetryableError);
    expect(primary.doGenerateCalls).toHaveLength(1);
  });

  it("rethrows configuration errors (401) as plain errors, without fallback", async () => {
    const primary = mockModel("test-primary", async () => {
      throw apiError(401);
    });
    const fallback = mockModel("test-fallback", async () => textResult('{"answer":"x"}'));
    const llm = createLlm({
      config: baseConfig(),
      models: resolver({ [PRIMARY]: primary, [FALLBACK]: fallback }),
    });

    const error = await llm.generateObject(objectInput()).catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(Error);
    expect(isRetryableError(error)).toBe(false);
    expect(fallback.doGenerateCalls).toHaveLength(0);
  });

  it("flags a served model that differs from the requested one", async () => {
    const primary = mockModel("test-primary", async () =>
      textResult('{"answer":"x"}', { modelId: "rerouted-model" }),
    );
    const records: LlmCallRecord[] = [];
    const llm = createLlm({
      config: baseConfig(),
      models: resolver({ [PRIMARY]: primary }),
      onCall: (record) => records.push(record),
    });

    await llm.generateObject(objectInput());

    expect(records[0]).toMatchObject({ servedModel: "rerouted-model", modelMismatch: true });
  });
});

describe("generateObject schema repair", () => {
  it("repairs once, then returns invalid_output", async () => {
    const primary = mockModel("test-primary", async () => textResult("this is not json"));
    const fallback = mockModel("test-fallback", async () => textResult('{"answer":"x"}'));
    const llm = createLlm({
      config: baseConfig(),
      models: resolver({ [PRIMARY]: primary, [FALLBACK]: fallback }),
    });

    const result = await llm.generateObject(objectInput());

    expect(result).toMatchObject({ ok: false, error: { kind: "invalid_output" } });
    expect(primary.doGenerateCalls).toHaveLength(2);
    expect(fallback.doGenerateCalls).toHaveLength(0);
    expect(lastUserText(primary.doGenerateCalls[1] as never)).toContain(
      'did not match the "answer" schema',
    );
  });

  it("repairs a schema mismatch and succeeds, summing usage over both attempts", async () => {
    let calls = 0;
    const primary = mockModel("test-primary", async () => {
      calls += 1;
      return calls === 1 ? textResult('{"answer":42}') : textResult('{"answer":"fixed"}');
    });
    const llm = createLlm({ config: baseConfig(), models: resolver({ [PRIMARY]: primary }) });

    const result = await llm.generateObject(objectInput());

    expect(result.ok && result.value).toMatchObject({
      object: { answer: "fixed" },
      usage: { inputTokens: 200, outputTokens: 40 },
    });
    expect(primary.doGenerateCalls).toHaveLength(2);
  });

  it("does not repair when the fallback already used the second attempt", async () => {
    const primary = mockModel("test-primary", async () => {
      throw apiError(502);
    });
    const fallback = mockModel("test-fallback", async () => textResult("{broken"));
    const llm = createLlm({
      config: baseConfig(),
      models: resolver({ [PRIMARY]: primary, [FALLBACK]: fallback }),
    });

    const result = await llm.generateObject(objectInput());

    expect(result).toMatchObject({ ok: false, error: { kind: "invalid_output" } });
    expect(fallback.doGenerateCalls).toHaveLength(1);
  });
});

describe("generateObject timeouts", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  it("falls back when the primary exceeds the per-attempt timeout", async () => {
    const primary = mockModel("test-primary", hang);
    const fallback = mockModel("test-fallback", async () => textResult('{"answer":"fast"}'));
    const llm = createLlm({
      config: baseConfig({ timeouts: { attemptMs: 30, totalMs: 1000 } }),
      models: resolver({ [PRIMARY]: primary, [FALLBACK]: fallback }),
    });

    const pending = llm.generateObject(objectInput());
    await vi.advanceTimersByTimeAsync(30);
    const result = await pending;
    expect(result.ok && result.value.model).toBe(FALLBACK);
    expect(primary.doGenerateCalls[0]?.abortSignal?.aborted).toBe(true);
  });

  it("throws RetryableError when every attempt times out", async () => {
    const llm = createLlm({
      config: baseConfig({ timeouts: { attemptMs: 20, totalMs: 1000 } }),
      models: resolver({ [PRIMARY]: mockModel("p", hang), [FALLBACK]: mockModel("f", hang) }),
    });

    const check = expect(llm.generateObject(objectInput())).rejects.toThrow(/timeout/);
    await vi.advanceTimersByTimeAsync(40);
    await check;
  });

  it("stops at the total deadline even if the attempt budget is not used up", async () => {
    const fallback = mockModel("test-fallback", hang);
    const llm = createLlm({
      config: baseConfig({ timeouts: { attemptMs: 100, totalMs: 150 } }),
      models: resolver({ [PRIMARY]: mockModel("p", hang), [FALLBACK]: fallback }),
    });

    const check = expect(llm.generateObject(objectInput())).rejects.toBeInstanceOf(RetryableError);
    await vi.advanceTimersByTimeAsync(149);
    expect(fallback.doGenerateCalls[0]?.abortSignal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await check;
    expect(fallback.doGenerateCalls[0]?.abortSignal?.aborted).toBe(true);
    expect((await llm.budget.status("support")).reserved).toEqual({ requests: 0, tokens: 0 });
  });

  it("releases a reservation that arrives after the total deadline without calling the model", async () => {
    const primary = mockModel("test-primary", async () => textResult('{"answer":"late"}'));
    const budget = createLlm({ config: baseConfig() }).budget;
    const hold = Promise.withResolvers<void>();
    const llm = createLlm({
      config: baseConfig({ timeouts: { attemptMs: 20, totalMs: 40 } }),
      budget: {
        ...budget,
        reserve: async (input) => {
          const reservation = await budget.reserve(input);
          await hold.promise;
          return reservation;
        },
      },
      models: resolver({ [PRIMARY]: primary }),
    });
    const check = expect(llm.generateObject(objectInput())).rejects.toThrow(/timeout/);
    await vi.advanceTimersByTimeAsync(40);
    await check;
    expect((await budget.status("support")).reserved.requests).toBe(1);
    hold.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(await budget.status("support")).toMatchObject({
      used: { requests: 0 },
      reserved: { requests: 0, tokens: 0 },
    });
    expect(primary.doGenerateCalls).toHaveLength(0);
  });

  it("bounds an uncooperative adapter and never starts a late fallback", async () => {
    const primary = mockModel("test-primary", () => new Promise(() => {}));
    const fallback = mockModel("test-fallback", hang);
    const llm = createLlm({
      config: baseConfig({ timeouts: { attemptMs: 100, totalMs: 40 } }),
      models: resolver({ [PRIMARY]: primary, [FALLBACK]: fallback }),
    });
    const check = expect(llm.generateObject(objectInput())).rejects.toThrow(/timeout/);
    await vi.advanceTimersByTimeAsync(40);
    await check;
    expect(primary.doGenerateCalls[0]?.abortSignal?.aborted).toBe(true);
    expect(fallback.doGenerateCalls).toHaveLength(0);
    expect((await llm.budget.status("support")).reserved).toEqual({ requests: 0, tokens: 0 });
  });
});

it("never repairs filtered non-JSON text, even when v7 throws during parsing", async () => {
  const primary = mockModel("test-primary", async () =>
    textResult("filtered text", { finish: "content-filter" }),
  );
  const llm = createLlm({ config: baseConfig(), models: resolver({ [PRIMARY]: primary }) });
  expect(await llm.generateObject(objectInput())).toMatchObject({
    ok: false,
    error: { kind: "refused" },
  });
  expect(primary.doGenerateCalls).toHaveLength(1);
});

it("honours provider Retry-After across fallback failures and subsequent calls", async () => {
  const clock = fakeClock();
  const primary = mockModel("test-primary", async () => {
    throw apiError(429, { "RETRY-AFTER": new Date(clock.now().getTime() + 9000).toUTCString() });
  });
  const fallback = mockModel("test-fallback", async () => {
    throw apiError(503);
  });
  const llm = createLlm({
    config: baseConfig(),
    clock,
    models: resolver({ [PRIMARY]: primary, [FALLBACK]: fallback }),
  });
  await expect(llm.generateObject(objectInput())).rejects.toMatchObject({ retryAfterMs: 9000 });
  clock.advance(8000);
  await expect(llm.generateObject(objectInput())).rejects.toMatchObject({ retryAfterMs: 1000 });
  expect(primary.doGenerateCalls).toHaveLength(1);
  expect(fallback.doGenerateCalls).toHaveLength(2);
  clock.advance(1000);
  await expect(llm.generateObject(objectInput())).rejects.toMatchObject({ retryAfterMs: 9000 });
  expect(primary.doGenerateCalls).toHaveLength(2);
});

it("does not treat an observer failure as a schema error or bill it twice", async () => {
  const primary = mockModel("test-primary", async () => textResult('{"answer":"yes"}'));
  const onCall = vi.fn(() => {
    throw new Error("observer failed");
  });
  const llm = createLlm({ config: baseConfig(), models: resolver({ [PRIMARY]: primary }), onCall });
  await expect(llm.generateObject(objectInput())).rejects.toThrow("observer failed");
  expect(primary.doGenerateCalls).toHaveLength(1);
  expect(onCall).toHaveBeenCalledTimes(1);
  expect(await llm.budget.status("support")).toMatchObject({
    used: { requests: 1, tokens: 120 },
    reserved: { requests: 0, tokens: 0 },
  });
});

it("quarantines a silently rerouted model from the raw response and alerts once", async () => {
  const primary = mockModel("test-primary", async () => ({
    ...textResult('{"answer":"yes"}'),
    response: { body: { modelVersion: "test-replacement" } },
  }));
  const onModelMismatch = vi.fn();
  const llm = createLlm({
    config: baseConfig(),
    models: resolver({ [PRIMARY]: primary }),
    onModelMismatch,
  });
  for (let i = 0; i < 2; i++)
    expect(await llm.generateObject(objectInput())).toMatchObject({
      ok: false,
      error: { kind: "invalid_output" },
    });
  expect(primary.doGenerateCalls).toHaveLength(1);
  expect(onModelMismatch).toHaveBeenCalledTimes(1);
  expect(onModelMismatch).toHaveBeenCalledWith(
    expect.objectContaining({ servedModel: "test-replacement", modelMismatch: true }),
  );
});

it("uses up the second attempt on a failed schema repair", async () => {
  let calls = 0;
  const primary = mockModel("test-primary", async () => {
    if (++calls === 1) return textResult("invalid");
    throw apiError(503);
  });
  const fallback = mockModel("test-fallback", async () => textResult('{"answer":"backup"}'));
  const llm = createLlm({
    config: baseConfig(),
    models: resolver({ [PRIMARY]: primary, [FALLBACK]: fallback }),
  });
  await expect(llm.generateObject(objectInput())).rejects.toSatisfy(isRetryableError);
  expect(primary.doGenerateCalls).toHaveLength(2);
  expect(fallback.doGenerateCalls).toHaveLength(0);
  expect(await llm.budget.status("support")).toMatchObject({
    used: { requests: 2, tokens: 120 },
    reserved: { requests: 0, tokens: 0 },
  });
});
