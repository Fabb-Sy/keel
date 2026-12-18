import type {
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4GenerateResult,
} from "@ai-sdk/provider";
import type { Clock } from "@keel/core";
import { APICallError, type EmbeddingModel, type LanguageModel } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { z } from "zod";
import type { LlmConfigInput, ModelResolver } from "../src/index.js";

/** Model specs used in tests are fakes: tests never name a real model. */
export const PRIMARY = "google:test-primary";
export const FALLBACK = "groq:test-fallback";

export const answerSchema = z.object({ answer: z.string() });

export function objectInput(agent = "support") {
  return {
    messages: [
      { role: "system" as const, content: "You answer questions for Demo Academy." },
      { role: "user" as const, content: "When does the next course start?" },
    ],
    schemaName: "answer",
    jsonSchema: z.toJSONSchema(answerSchema) as Record<string, unknown>,
    parse: (value: unknown) => answerSchema.parse(value),
    meta: { agent, promptVersion: "support@1", traceId: "trace-1" },
  };
}

export function textResult(
  text: string,
  options: {
    finish?: LanguageModelV4GenerateResult["finishReason"]["unified"];
    modelId?: string;
  } = {},
): LanguageModelV4GenerateResult {
  return {
    content: [{ type: "text", text }],
    finishReason: { unified: options.finish ?? "stop", raw: undefined },
    usage: {
      inputTokens: { total: 100, noCache: 100, cacheRead: undefined, cacheWrite: undefined },
      outputTokens: { total: 20, text: 20, reasoning: undefined },
    },
    warnings: [],
    ...(options.modelId === undefined ? {} : { response: { modelId: options.modelId } }),
  };
}

export function apiError(
  statusCode: number,
  headers?: Record<string, string>,
  body?: string,
): APICallError {
  return new APICallError({
    message: `HTTP ${statusCode}`,
    url: "https://provider.invalid/v1",
    requestBodyValues: {},
    statusCode,
    ...(headers === undefined ? {} : { responseHeaders: headers }),
    ...(body === undefined ? {} : { responseBody: body }),
    isRetryable: statusCode === 429 || statusCode >= 500,
  });
}

export function connectionRefused(): APICallError {
  const cause = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), {
    code: "ECONNREFUSED",
  });
  return new APICallError({
    message: "Cannot connect to API",
    url: "https://provider.invalid/v1",
    requestBodyValues: {},
    cause,
    isRetryable: true,
  });
}

/** Never resolves; rejects with the abort reason when the call's signal fires. */
export function hang(options: LanguageModelV4CallOptions): Promise<LanguageModelV4GenerateResult> {
  return new Promise((_, reject) => {
    const signal = options.abortSignal;
    if (!signal) return;
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

export function mockModel(
  modelId: string,
  doGenerate: (options: LanguageModelV4CallOptions) => Promise<LanguageModelV4GenerateResult>,
): MockLanguageModelV4 {
  return new MockLanguageModelV4({ provider: "mock", modelId, doGenerate });
}

export function resolver(
  models: Record<string, LanguageModelV4>,
  embedding?: EmbeddingModel,
): ModelResolver {
  return {
    languageModel: (spec): LanguageModel => {
      const model = models[spec];
      if (!model) throw new Error(`no mock model for ${spec}`);
      return model;
    },
    embeddingModel: (spec) => {
      if (!embedding) throw new Error(`no mock embedding model for ${spec}`);
      return embedding;
    },
  };
}

export function baseConfig(overrides: Partial<LlmConfigInput> = {}): LlmConfigInput {
  return {
    providers: {
      google: { kind: "google", trainsOnData: true, apiKey: "test-key" },
      groq: { kind: "groq", trainsOnData: false, apiKey: "test-key" },
    },
    routes: { primary: PRIMARY, fallback: FALLBACK },
    budgets: { defaultCaps: { requests: 100, tokens: 1_000_000 } },
    privacy: { dataClass: "synthetic", allowTrainingProviders: true },
    ...overrides,
  };
}

export function fakeClock(
  start = "2026-12-17T12:00:00Z",
): Clock & { advance(ms: number): void; set(iso: string): void } {
  let now = new Date(start).getTime();
  return {
    now: () => new Date(now),
    advance: (ms) => {
      now += ms;
    },
    set: (iso) => {
      now = new Date(iso).getTime();
    },
  };
}

/** The last user message text a mock model received. */
export function lastUserText(options: LanguageModelV4CallOptions): string {
  const last = [...options.prompt].reverse().find((message) => message.role === "user");
  if (last?.role !== "user") return "";
  return last.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}
