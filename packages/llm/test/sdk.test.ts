import { createGoogle } from "@ai-sdk/google";
import { registerTelemetry } from "ai";
import { MockEmbeddingModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { createEmbedder, createLlm, type LlmCallRecord } from "../src/index.js";
import {
  apiError,
  baseConfig,
  mockModel,
  objectInput,
  PRIMARY,
  resolver,
  textResult,
} from "./helpers.js";

const privacy = {
  dataClass: "synthetic" as const,
  allowTrainingProviders: true,
  whatsappMode: "test" as const,
};
const meta = { agent: "knowledge", promptVersion: "test" };
const settings = {
  providers: baseConfig().providers,
  privacy,
  model: "google:test-embedding",
  dimensions: 2,
};

describe("installed SDK", () => {
  it("sends the requested dimensions and purpose in single and batch requests without poisoning the ledger when usage is omitted", async () => {
    const bodies: unknown[] = [];
    const provider = createGoogle({
      apiKey: "placeholder",
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return Response.json(
          bodies.length === 1
            ? { embedding: { values: [3, 4] } }
            : { embeddings: [{ values: [3, 4] }, { values: [4, 3] }] },
        );
      },
    });
    const embedder = createEmbedder({
      ...settings,
      models: resolver({}, provider.embeddingModel("test-embedding")),
    });
    const llm = createLlm({ config: baseConfig(), embedder });
    const query = await llm.embed({ texts: ["one"], purpose: "query", meta });
    const documents = await llm.embed({ texts: ["two", "three"], purpose: "document", meta });
    expect(query.ok && query.value.vectors).toEqual([[0.6, 0.8]]);
    expect(documents.ok && documents.value.vectors).toEqual([
      [0.6, 0.8],
      [0.8, 0.6],
    ]);
    const document = expect.objectContaining({
      outputDimensionality: 2,
      taskType: "RETRIEVAL_DOCUMENT",
    });
    expect(bodies).toMatchObject([
      { outputDimensionality: 2, taskType: "RETRIEVAL_QUERY" },
      { requests: [document, document] },
    ]);
    expect(await llm.budget.status("knowledge")).toMatchObject({
      used: { requests: 2, tokens: 4 },
      reserved: { requests: 0, tokens: 0 },
    });
  });
  it("reserves per provider batch before the SDK can fan out", async () => {
    const model = new MockEmbeddingModelV4({
      maxEmbeddingsPerCall: 2,
      doEmbed: async ({ values }) => ({ embeddings: values.map(() => [1, 1]), warnings: [] }),
    });
    const embedder = createEmbedder({ ...settings, models: resolver({}, model) });
    const llm = createLlm({
      config: baseConfig({ budgets: { defaultCaps: { requests: 1, tokens: 10000 } } }),
      embedder,
    });
    expect(
      await llm.embed({ texts: ["one", "two", "three"], purpose: "document", meta }),
    ).toMatchObject({ error: { kind: "budget_exhausted" } });
    expect(model.doEmbedCalls).toHaveLength(1);
    expect(model.doEmbedCalls[0]?.values).toEqual(["one", "two"]);
  });
  it("aborts an embedding at the total deadline and releases the reservation", async () => {
    vi.useFakeTimers();
    try {
      const model = new MockEmbeddingModelV4({ doEmbed: () => new Promise(() => {}) });
      const embedder = createEmbedder({ ...settings, models: resolver({}, model) });
      const llm = createLlm({
        config: baseConfig({ timeouts: { attemptMs: 80, totalMs: 20 } }),
        embedder,
      });
      const check = expect(llm.embed({ texts: ["one"], purpose: "query", meta })).rejects.toThrow(
        /timeout/,
      );
      await vi.advanceTimersByTimeAsync(20);
      await check;
      expect(model.doEmbedCalls[0]?.abortSignal?.aborted).toBe(true);
      expect((await llm.budget.status("knowledge")).reserved).toEqual({ requests: 0, tokens: 0 });
    } finally {
      vi.useRealTimers();
    }
  });
  it("does not let the SDK retry an embedding error", async () => {
    const model = new MockEmbeddingModelV4({
      doEmbed: async () => {
        throw apiError(503);
      },
    });
    const embedder = createEmbedder({ ...settings, models: resolver({}, model) });
    const llm = createLlm({ config: baseConfig(), embedder });
    await expect(llm.embed({ texts: ["one"], purpose: "query", meta })).rejects.toThrow(
      /server_error/,
    );
    expect(model.doEmbedCalls).toHaveLength(1);
    expect((await llm.budget.status("knowledge")).reserved).toEqual({ requests: 0, tokens: 0 });
  });
  it("rejects unusable embedding vectors as permanent invalid output", async () => {
    const model = new MockEmbeddingModelV4({
      doEmbed: async () => ({ embeddings: [[0, 0]], warnings: [] }),
    });
    const embedder = createEmbedder({ ...settings, models: resolver({}, model) });
    const llm = createLlm({ config: baseConfig(), embedder });
    expect(await llm.embed({ texts: ["one"], purpose: "query", meta })).toMatchObject({
      error: { kind: "invalid_output" },
    });
    expect(model.doEmbedCalls).toHaveLength(1);
  });
  it("redacts generation and standalone embedding events actually delivered to SDK integrations", async () => {
    const events: unknown[] = [];
    const capture = (event: unknown) => {
      events.push(event);
    };
    registerTelemetry({
      onStart: capture,
      onEnd: capture,
      onStepStart: capture,
      onStepEnd: capture,
      onLanguageModelCallStart: capture,
      onLanguageModelCallEnd: capture,
      onEmbedStart: capture,
      onEmbedEnd: capture,
    });
    const primary = mockModel("test-primary", async () => ({
      ...textResult('{"answer":"private-completion"}'),
      response: { body: { modelVersion: "test-primary", candidates: ["private-body"] } },
    }));
    const model = new MockEmbeddingModelV4({
      doEmbed: async () => ({ embeddings: [[1, 0]], warnings: [] }),
    });
    const models = resolver({ [PRIMARY]: primary }, model);
    const embedder = createEmbedder({ ...settings, models });
    const records: LlmCallRecord[] = [];
    const llm = createLlm({ config: baseConfig(), models, onCall: (r) => records.push(r) });
    const input = objectInput();
    expect(
      (
        await llm.generateObject({
          ...input,
          messages: [{ role: "user", content: "private-prompt" }],
        })
      ).ok,
    ).toBe(true);
    await embedder.embed(["private-document"]);
    const payload = JSON.stringify({ events, records });
    expect(payload).toContain("keel.llm.generateObject");
    expect(payload).toContain("keel.llm.embed");
    expect(payload).not.toContain("private-");
  });
});
