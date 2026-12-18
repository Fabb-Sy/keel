import { isRetryableError } from "@keel/core";
import { MockEmbeddingModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import { createEmbedder, createFakeEmbedder, createLlm, type Embedder } from "../src/index.js";
import { apiError, baseConfig, mockModel, PRIMARY, resolver, textResult } from "./helpers.js";

const EMBEDDING = "google:test-embedding";
const meta = { agent: "knowledge", promptVersion: "ingest@1" };

function norm(vector: number[]): number {
  return Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
}

function cosine(a: number[], b: number[]): number {
  return a.reduce((sum, value, index) => sum + value * (b[index] ?? 0), 0);
}

describe("createEmbedder", () => {
  it("requests outputDimensionality, sets the task type and L2-normalises", async () => {
    const model = new MockEmbeddingModelV4({
      provider: "mock",
      modelId: "test-embedding",
      maxEmbeddingsPerCall: 10,
      doEmbed: async ({ values }) => ({
        embeddings: values.map(() => new Array<number>(768).fill(2)),
        usage: { tokens: 12 },
        warnings: [],
      }),
    });
    const config = baseConfig();
    const embedder = createEmbedder({
      model: EMBEDDING,
      providers: config.providers,
      privacy: { dataClass: "synthetic", allowTrainingProviders: true, whatsappMode: "test" },
      models: resolver({}, model),
    });

    const result = await embedder.embed(["a", "b"], { purpose: "query" });

    expect(embedder).toMatchObject({ model: EMBEDDING, dimensions: 768 });
    expect(result.tokens).toBe(12);
    expect(result.vectors).toHaveLength(2);
    for (const vector of result.vectors) expect(norm(vector)).toBeCloseTo(1, 10);
    expect(model.doEmbedCalls[0]).toMatchObject({
      dimensions: 768,
      providerOptions: { google: { taskType: "RETRIEVAL_QUERY" } },
    });
  });

  it("fails loudly when the provider returns the wrong dimensions", async () => {
    const model = new MockEmbeddingModelV4({
      doEmbed: async ({ values }) => ({ embeddings: values.map(() => [1, 0, 0]), warnings: [] }),
    });
    const config = baseConfig();
    const embedder = createEmbedder({
      model: EMBEDDING,
      dimensions: 768,
      providers: config.providers,
      privacy: { dataClass: "synthetic", allowTrainingProviders: true, whatsappMode: "test" },
      models: resolver({}, model),
    });
    await expect(embedder.embed(["a"])).rejects.toThrow(/3 dimensions, expected 768/);
  });
});

describe("createFakeEmbedder", () => {
  it("is deterministic, normalised and puts related texts closer together", async () => {
    const embedder = createFakeEmbedder({ dimensions: 64 });
    const [first, again, related, unrelated] = (
      await embedder.embed([
        "Demo Academy course schedule",
        "Demo Academy course schedule",
        "course schedule for Demo Academy students",
        "refund policy",
      ])
    ).vectors as [number[], number[], number[], number[]];

    expect(first).toEqual(again);
    expect(first).toHaveLength(64);
    expect(norm(first)).toBeCloseTo(1, 10);
    expect(cosine(first, related)).toBeGreaterThan(cosine(first, unrelated));
  });
});

describe("llm.embed", () => {
  it("returns vectors with usage and counts against the agent budget", async () => {
    const llm = createLlm({
      config: baseConfig({
        prices: { "fake:hash-embedder": { inputUsdPerMillion: 1, outputUsdPerMillion: 0 } },
      }),
      models: resolver({ [PRIMARY]: mockModel("p", async () => textResult("{}")) }),
      embedder: createFakeEmbedder({ dimensions: 8 }),
    });

    const result = await llm.embed({ texts: ["hello world"], purpose: "document", meta });

    expect(result.ok && result.value).toMatchObject({
      model: "fake:hash-embedder",
      usage: { inputTokens: 3, outputTokens: 0, costMicros: 3 },
    });
    expect((await llm.budget.status("knowledge")).used.requests).toBe(1);
  });

  it("throws RetryableError on a transient embedding failure", async () => {
    const failing: Embedder = {
      model: "google:test-embedding",
      dimensions: 8,
      embed: async () => {
        throw apiError(503);
      },
    };
    const llm = createLlm({
      config: baseConfig(),
      models: resolver({ [PRIMARY]: mockModel("p", async () => textResult("{}")) }),
      embedder: failing,
    });

    const error = await llm
      .embed({ texts: ["x"], purpose: "query", meta })
      .catch((thrown: unknown) => thrown);
    expect(isRetryableError(error)).toBe(true);
  });

  it("returns budget_exhausted when the agent is out of requests", async () => {
    const llm = createLlm({
      config: baseConfig({ budgets: { defaultCaps: { requests: 1, tokens: 1_000 } } }),
      models: resolver({ [PRIMARY]: mockModel("p", async () => textResult("{}")) }),
      embedder: createFakeEmbedder({ dimensions: 8 }),
    });
    await llm.embed({ texts: ["x"], purpose: "query", meta });
    expect(await llm.embed({ texts: ["y"], purpose: "query", meta })).toEqual({
      ok: false,
      error: { kind: "budget_exhausted" },
    });
  });
});
