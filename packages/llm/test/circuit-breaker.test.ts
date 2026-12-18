import { isRetryableError } from "@keel/core";
import { describe, expect, it } from "vitest";
import { createCircuitBreaker, createLlm } from "../src/index.js";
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

describe("circuit breaker", () => {
  it("opens after 5 consecutive transient failures and half-opens after 60 s for one probe", () => {
    const clock = fakeClock();
    const breaker = createCircuitBreaker({ clock, failureThreshold: 5, openMs: 60_000 });

    for (let i = 0; i < 4; i++) breaker.recordFailure("google");
    expect(breaker.state("google")).toBe("closed");
    breaker.recordFailure("google");
    expect(breaker.state("google")).toBe("open");
    expect(breaker.tryAcquire("google")).toBe(false);
    expect(breaker.tryAcquire("groq")).toBe(true);

    clock.advance(59_999);
    expect(breaker.tryAcquire("google")).toBe(false);
    clock.advance(1);
    expect(breaker.state("google")).toBe("half_open");
    expect(breaker.tryAcquire("google")).toBe(true);
    // Only one probe while it is in flight.
    expect(breaker.tryAcquire("google")).toBe(false);

    breaker.recordSuccess("google");
    expect(breaker.state("google")).toBe("closed");
    expect(breaker.tryAcquire("google")).toBe(true);
  });

  it("re-opens for a full period when the probe fails", () => {
    const clock = fakeClock();
    const breaker = createCircuitBreaker({ clock, failureThreshold: 5, openMs: 60_000 });
    for (let i = 0; i < 5; i++) breaker.recordFailure("google");
    clock.advance(60_000);
    expect(breaker.tryAcquire("google")).toBe(true);

    breaker.recordFailure("google");
    expect(breaker.state("google")).toBe("open");
    clock.advance(59_000);
    expect(breaker.tryAcquire("google")).toBe(false);
    clock.advance(1_000);
    expect(breaker.tryAcquire("google")).toBe(true);
  });

  it("a success resets the consecutive failure count", () => {
    const breaker = createCircuitBreaker({
      clock: fakeClock(),
      failureThreshold: 5,
      openMs: 60_000,
    });
    for (let i = 0; i < 4; i++) breaker.recordFailure("google");
    breaker.recordSuccess("google");
    for (let i = 0; i < 4; i++) breaker.recordFailure("google");
    expect(breaker.state("google")).toBe("closed");
  });

  it("skips an open provider inside createLlm without calling it", async () => {
    const clock = fakeClock();
    const primary = mockModel("test-primary", async () => {
      throw apiError(503);
    });
    const llm = createLlm({
      config: baseConfig({ routes: { primary: PRIMARY } }),
      clock,
      models: resolver({ [PRIMARY]: primary }),
    });

    for (let i = 0; i < 5; i++) {
      await expect(llm.generateObject(objectInput())).rejects.toSatisfy(isRetryableError);
    }
    expect(llm.breaker.state("google")).toBe("open");

    await expect(llm.generateObject(objectInput())).rejects.toThrow(/circuit_open/);
    expect(primary.doGenerateCalls).toHaveLength(5);

    // After 60 s a single probe goes out; it succeeds and closes the breaker.
    primary.doGenerate = async () => textResult('{"answer":"recovered"}');
    clock.advance(60_000);
    const result = await llm.generateObject(objectInput());
    expect(result.ok).toBe(true);
    expect(llm.breaker.state("google")).toBe("closed");
  });

  it("routes straight to the fallback while the primary is open", async () => {
    const primary = mockModel("test-primary", async () => textResult('{"answer":"primary"}'));
    const fallback = mockModel("test-fallback", async () => textResult('{"answer":"fallback"}'));
    const breaker = createCircuitBreaker({
      clock: fakeClock(),
      failureThreshold: 5,
      openMs: 60_000,
    });
    for (let i = 0; i < 5; i++) breaker.recordFailure("google");
    const llm = createLlm({
      config: baseConfig(),
      breaker,
      models: resolver({ [PRIMARY]: primary, [FALLBACK]: fallback }),
    });

    const result = await llm.generateObject(objectInput());

    expect(result.ok && result.value.model).toBe(FALLBACK);
    expect(primary.doGenerateCalls).toHaveLength(0);
  });

  it("does not count refusals as provider failures", async () => {
    const primary = mockModel("test-primary", async () =>
      textResult("", { finish: "content-filter" }),
    );
    const llm = createLlm({ config: baseConfig(), models: resolver({ [PRIMARY]: primary }) });
    for (let i = 0; i < 6; i++) await llm.generateObject(objectInput());
    expect(llm.breaker.state("google")).toBe("closed");
  });
});

it("ignores late results from before a trip while a single probe is pending", async () => {
  const clock = fakeClock();
  const late = Promise.withResolvers<ReturnType<typeof textResult>>();
  const probe = Promise.withResolvers<ReturnType<typeof textResult>>();
  const started = Promise.withResolvers<void>();
  let calls = 0;
  const primary = mockModel("test-primary", async () => {
    calls++;
    if (calls === 1) return late.promise;
    if (calls <= 6) throw apiError(503);
    started.resolve();
    return probe.promise;
  });
  const llm = createLlm({
    config: baseConfig({ routes: { primary: PRIMARY } }),
    models: resolver({ [PRIMARY]: primary }),
    clock,
  });
  const old = llm.generateObject(objectInput());
  for (let i = 0; i < 5; i++)
    await expect(llm.generateObject(objectInput())).rejects.toSatisfy(isRetryableError);
  clock.advance(60_000);
  const probing = llm.generateObject(objectInput());
  await started.promise;
  late.resolve(textResult('{"answer":"late"}'));
  await old;
  expect(llm.breaker.state("google")).toBe("half_open");
  const others = await Promise.allSettled(
    Array.from({ length: 12 }, () => llm.generateObject(objectInput())),
  );
  expect(others.every((r) => r.status === "rejected" && isRetryableError(r.reason))).toBe(true);
  expect(calls).toBe(7);
  probe.resolve(textResult('{"answer":"healthy"}'));
  expect((await probing).ok).toBe(true);
  expect(llm.breaker.state("google")).toBe("closed");
  expect(await llm.budget.status("support")).toMatchObject({
    used: { requests: 7 },
    reserved: { requests: 0, tokens: 0 },
  });
});
