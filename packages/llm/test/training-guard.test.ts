import { MockEmbeddingModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import {
  assertTrainingPolicy,
  createEmbedder,
  createLlm,
  createModelResolver,
  TrainingPolicyError,
} from "../src/index.js";
import { baseConfig, FALLBACK, mockModel, PRIMARY, resolver, textResult } from "./helpers.js";

const models = resolver({
  [PRIMARY]: mockModel("p", async () => textResult("{}")),
  [FALLBACK]: mockModel("f", async () => textResult("{}")),
});

describe("training provider guard", () => {
  it("rejects a training provider when LLM_ALLOW_TRAINING_PROVIDERS=false", () => {
    expect(() =>
      createLlm({
        config: baseConfig({ privacy: { dataClass: "synthetic", allowTrainingProviders: false } }),
        models,
      }),
    ).toThrow(TrainingPolicyError);
  });

  it("rejects a training provider when PRIVACY_DATA_CLASS=real, even if training is allowed", () => {
    expect(() =>
      createLlm({
        config: baseConfig({ privacy: { dataClass: "real", allowTrainingProviders: true } }),
        models,
      }),
    ).toThrow(/PRIVACY_DATA_CLASS=real/);
  });

  it("rejects a training provider when WHATSAPP_MODE=production", () => {
    expect(() =>
      createLlm({
        config: baseConfig({
          privacy: {
            dataClass: "synthetic",
            allowTrainingProviders: true,
            whatsappMode: "production",
          },
        }),
        models,
      }),
    ).toThrow(/WHATSAPP_MODE=production/);
  });

  it("allows a training provider for synthetic data when explicitly allowed", () => {
    expect(() => createLlm({ config: baseConfig(), models })).not.toThrow();
  });

  it("allows non-training providers with real data", () => {
    expect(() =>
      createLlm({
        config: baseConfig({
          routes: { primary: FALLBACK },
          privacy: { dataClass: "real", allowTrainingProviders: false },
        }),
        models,
      }),
    ).not.toThrow();
  });

  it("guards the embedding provider too", () => {
    const config = baseConfig();
    expect(() =>
      createEmbedder({
        model: "google:test-embedding",
        providers: config.providers,
        privacy: { dataClass: "real", allowTrainingProviders: false, whatsappMode: "test" },
        models,
      }),
    ).toThrow(TrainingPolicyError);
  });
});

const restricted = baseConfig({
  routes: { primary: FALLBACK },
  privacy: { dataClass: "real", allowTrainingProviders: false },
});
it("rejects a training fallback even behind an approved primary", () => {
  expect(() =>
    createLlm({
      config: { ...restricted, routes: { primary: FALLBACK, fallback: PRIMARY } },
      models,
    }),
  ).toThrow(TrainingPolicyError);
});
it.each(["google:unapproved", "missing:unknown", "constructor:unknown", "fake:hash-embedder"])(
  "rejects a custom embedder with an unsafe or unknown policy (%s)",
  (model) => {
    expect(() =>
      createLlm({
        config: restricted,
        models,
        embedder: { model, dimensions: 1, embed: async () => ({ vectors: [[1]], tokens: 1 }) },
      }),
    ).toThrow(TrainingPolicyError);
  },
);
it("keeps the real embedding provider policy if the host mislabels that provider", () => {
  const embedder = createEmbedder({
    model: "google:test",
    providers: restricted.providers,
    privacy: { dataClass: "synthetic", allowTrainingProviders: true, whatsappMode: "test" },
    models: resolver({}, new MockEmbeddingModelV4()),
  });
  const providers = {
    ...restricted.providers,
    google: { kind: "google" as const, trainsOnData: false },
  };
  expect(() => createLlm({ config: { ...restricted, providers }, embedder, models })).toThrow(
    TrainingPolicyError,
  );
});
it("requires an explicit training declaration even when synthetic training is allowed", () => {
  expect(() =>
    assertTrainingPolicy({
      providers: {},
      privacy: { dataClass: "synthetic", allowTrainingProviders: true, whatsappMode: "test" },
      specs: ["unknown:test"],
    }),
  ).toThrow(TrainingPolicyError);
});

it("checks both methods of a standalone model resolver before constructing a client", () => {
  const resolver = createModelResolver(restricted.providers);
  expect(() => resolver.embeddingModel("google:test")).toThrow(TrainingPolicyError);
  expect(() => resolver.languageModel("google:test")).toThrow(TrainingPolicyError);
});

it("refuses a prebuilt resolver that contradicts the host fallback or embedding policy", () => {
  const models = createModelResolver(restricted.providers, {
    dataClass: "synthetic",
    allowTrainingProviders: true,
    whatsappMode: "test",
  });
  const providers = {
    ...restricted.providers,
    google: { kind: "google" as const, trainsOnData: false },
  };
  expect(() =>
    createLlm({
      config: { ...restricted, providers, routes: { primary: FALLBACK, fallback: PRIMARY } },
      models,
    }),
  ).toThrow(TrainingPolicyError);
  expect(() =>
    createEmbedder({
      model: "google:test",
      models,
      providers,
      privacy: { dataClass: "real", allowTrainingProviders: false, whatsappMode: "test" },
    }),
  ).toThrow(TrainingPolicyError);
});
