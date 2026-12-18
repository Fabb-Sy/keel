import { APICallError } from "ai";
import { describe, expect, it } from "vitest";
import {
  classifyError,
  costMicros,
  llmConfigFromEnv,
  parseLlmConfig,
  parseModelSpec,
  telemetryOptions,
} from "../src/index.js";
import { apiError, baseConfig, connectionRefused } from "./helpers.js";

describe("classifyError", () => {
  it("treats 429, 5xx, timeouts and connection failures as transient", () => {
    expect(classifyError(apiError(429, { "retry-after": "2" }))).toEqual({
      type: "transient",
      reason: "rate_limited",
      retryAfterMs: 2000,
    });
    expect(classifyError(apiError(500))).toMatchObject({
      type: "transient",
      reason: "server_error",
    });
    expect(classifyError(apiError(503))).toMatchObject({
      type: "transient",
      reason: "server_error",
    });
    expect(classifyError(connectionRefused())).toMatchObject({
      type: "transient",
      reason: "network",
    });
    expect(
      classifyError(Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" })),
    ).toMatchObject({
      type: "transient",
      reason: "network",
    });
    expect(classifyError(new DOMException("timed out", "TimeoutError"))).toMatchObject({
      type: "transient",
      reason: "timeout",
    });
  });

  it("maps context length errors to a Result error and auth errors to fatal", () => {
    expect(
      classifyError(apiError(400, undefined, "maximum context length is 8192 tokens")),
    ).toEqual({
      type: "result",
      error: { kind: "context_too_long" },
    });
    expect(classifyError(apiError(400, undefined, "bad request"))).toEqual({ type: "fatal" });
    expect(classifyError(apiError(401))).toEqual({ type: "fatal" });
    expect(classifyError(new Error("bug"))).toEqual({ type: "fatal" });
  });
});

describe("config", () => {
  it("splits model specs on the first colon only", () => {
    expect(parseModelSpec("ollama:qwen-test:4b")).toEqual({
      provider: "ollama",
      modelId: "qwen-test:4b",
    });
    expect(() => parseModelSpec("no-provider")).toThrow();
  });

  it("applies the documented defaults", () => {
    const config = parseLlmConfig(baseConfig());
    expect(config.timeouts).toEqual({ attemptMs: 12_000, totalMs: 25_000 });
    expect(config.breaker).toEqual({ failureThreshold: 5, openMs: 60_000 });
    expect(config.budgets.softLimitRatio).toBe(0.8);
  });

  it("rejects a route whose provider is not configured", () => {
    expect(() => parseLlmConfig(baseConfig({ routes: { primary: "nowhere:model" } }))).toThrow(
      /not configured/,
    );
  });

  it("computes cost in micro-USD from per-million prices, 0 when unpriced", () => {
    expect(
      costMicros(
        { inputUsdPerMillion: 0.5, outputUsdPerMillion: 2 },
        { inputTokens: 1000, outputTokens: 100 },
      ),
    ).toBe(700);
    expect(costMicros(undefined, { inputTokens: 1000, outputTokens: 100 })).toBe(0);
  });

  it("builds config from env names without hard-coding models", () => {
    const { llm, embedding } = llmConfigFromEnv({
      PRIVACY_DATA_CLASS: "synthetic",
      LLM_ALLOW_TRAINING_PROVIDERS: true,
      LLM_DEFAULT_MODEL: "env-default-model",
      LLM_FALLBACK_PROVIDER: "groq",
      LLM_FALLBACK_MODEL: "env-fallback-model",
      LLM_DAILY_REQUEST_BUDGET: 400,
      LLM_EMBEDDING_MODEL: "env-embedding-model",
      LLM_EMBEDDING_DIMENSIONS: 768,
    });
    expect(llm.routes).toEqual({
      primary: "google:env-default-model",
      fallback: "groq:env-fallback-model",
    });
    expect(llm.budgets.defaultCaps.requests).toBe(400);
    expect(llm.providers.google?.trainsOnData).toBe(true);
    expect(llm.providers.ollama).toMatchObject({ kind: "openai-compatible", trainsOnData: false });
    expect(embedding).toEqual({ model: "google:env-embedding-model", dimensions: 768 });
    expect(() => parseLlmConfig(llm)).not.toThrow();
  });
});

describe("telemetry", () => {
  it("disables input and output recording and allowlists four metadata keys", () => {
    const options = telemetryOptions("keel.llm.generateObject", {
      agent: "support",
      promptVersion: "support@1",
      model: "google:test-primary",
      route: "primary",
    });
    expect(options.telemetry).toMatchObject({
      isEnabled: true,
      recordInputs: false,
      recordOutputs: false,
    });
    expect(Object.keys(options.runtimeContext).sort()).toEqual([
      "agent",
      "model",
      "promptVersion",
      "route",
    ]);
  });
});

it("does not retry unknown errors on a provider hint or fetch message alone", () => {
  expect(classifyError(new TypeError("fetch failed"))).toEqual({ type: "fatal" });
  expect(
    classifyError(
      new APICallError({
        message: "unknown",
        url: "https://example.invalid",
        requestBodyValues: {},
        isRetryable: true,
      }),
    ),
  ).toEqual({ type: "fatal" });
  expect(classifyError(apiError(600))).toEqual({ type: "fatal" });
});
it("drops undeclared context even when supplied through a typed variable", () => {
  const metadata = {
    agent: "support",
    promptVersion: "test",
    model: "test",
    route: "primary" as const,
    prompt: "hidden",
    traceId: "extra",
  };
  expect(telemetryOptions("test", metadata).runtimeContext).toEqual({
    agent: "support",
    promptVersion: "test",
    model: "test",
    route: "primary",
  });
});
