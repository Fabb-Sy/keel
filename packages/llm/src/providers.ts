import { createGoogle } from "@ai-sdk/google";
import { createGroq } from "@ai-sdk/groq";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { EmbeddingModel, LanguageModel } from "ai";
import type { PrivacyConfig, ProviderConfig } from "./config.js";
import { parseModelSpec } from "./model-spec.js";
import { assertTrainingPolicy, TrainingPolicyError } from "./training-guard.js";

/** Resolves a `provider:modelId` spec to an AI SDK model. Injected in tests with mock models. */
export interface ModelResolver {
  languageModel(spec: string): LanguageModel;
  embeddingModel(spec: string): EmbeddingModel;
}

// Preserve the original provider declarations when a resolver crosses a factory boundary.
const origins = new WeakMap<ModelResolver, Readonly<Record<string, ProviderConfig>>>();

export function checkResolver(
  models: ModelResolver,
  providers: Readonly<Record<string, ProviderConfig>>,
  specs: readonly string[],
) {
  const origin = origins.get(models);
  if (!origin) return; // Test resolvers have no SDK clients.
  for (const spec of specs) {
    const { provider } = parseModelSpec(spec);
    const original = origin[provider];
    const declared = providers[provider];
    if (
      !original ||
      original.kind !== declared?.kind ||
      original.trainsOnData !== declared.trainsOnData ||
      original.baseURL !== declared.baseURL
    ) {
      throw new TrainingPolicyError(`resolver declaration differs for ${provider}`);
    }
  }
}

type ProviderInstance = {
  languageModel(modelId: string): LanguageModel;
  embeddingModel(modelId: string): EmbeddingModel;
};

function instantiate(name: string, config: ProviderConfig): ProviderInstance {
  switch (config.kind) {
    case "google": {
      const provider = createGoogle({
        ...(config.apiKey === undefined ? {} : { apiKey: config.apiKey }),
        ...(config.baseURL === undefined ? {} : { baseURL: config.baseURL }),
      });
      return {
        languageModel: (id) => provider.languageModel(id),
        embeddingModel: (id) => provider.embeddingModel(id),
      };
    }
    case "groq": {
      const provider = createGroq({
        ...(config.apiKey === undefined ? {} : { apiKey: config.apiKey }),
        ...(config.baseURL === undefined ? {} : { baseURL: config.baseURL }),
      });
      return {
        languageModel: (id) => provider.languageModel(id),
        embeddingModel: () => {
          throw new Error(`provider "${name}" (groq) has no embedding models`);
        },
      };
    }
    case "openai-compatible": {
      const provider = createOpenAICompatible({
        name,
        baseURL: config.baseURL,
        ...(config.apiKey === undefined ? {} : { apiKey: config.apiKey }),
      });
      return {
        languageModel: (id) => provider.chatModel(id),
        embeddingModel: (id) => provider.embeddingModel(id),
      };
    }
  }
}

/** Builds real provider clients lazily from config. Nothing here names a model. */
export function createModelResolver(
  providers: Readonly<Record<string, ProviderConfig>>,
  privacy: PrivacyConfig = {
    dataClass: "real",
    allowTrainingProviders: false,
    whatsappMode: "production",
  },
): ModelResolver {
  const configured = structuredClone(providers);
  const policy = { ...privacy };
  const instances = new Map<string, ProviderInstance>();
  const instance = (name: string): ProviderInstance => {
    const existing = instances.get(name);
    if (existing) return existing;
    const config = configured[name];
    if (!config) throw new Error(`provider "${name}" is not configured`);
    const created = instantiate(name, config);
    instances.set(name, created);
    return created;
  };
  const resolver: ModelResolver = {
    languageModel: (spec) => {
      assertTrainingPolicy({ providers: configured, privacy: policy, specs: [spec] });
      const { provider, modelId } = parseModelSpec(spec);
      return instance(provider).languageModel(modelId);
    },
    embeddingModel: (spec) => {
      assertTrainingPolicy({ providers: configured, privacy: policy, specs: [spec] });
      const { provider, modelId } = parseModelSpec(spec);
      return instance(provider).embeddingModel(modelId);
    },
  };
  origins.set(resolver, configured);
  return Object.freeze(resolver);
}
