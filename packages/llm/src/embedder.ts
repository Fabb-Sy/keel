import { embedMany } from "ai";
import type { PrivacyConfig, ProviderConfig } from "./config.js";
import { estimateTokens } from "./cost.js";
import { parseModelSpec } from "./model-spec.js";
import { checkResolver, createModelResolver, type ModelResolver } from "./providers.js";
import { type LlmTelemetryMetadata, telemetryOptions } from "./telemetry.js";
import { assertTrainingPolicy } from "./training-guard.js";

export const DEFAULT_EMBEDDING_DIMENSIONS = 768;

export interface EmbedOptions {
  purpose?: "query" | "document";
  signal?: AbortSignal;
  telemetry?: Omit<LlmTelemetryMetadata, "model" | "route">;
}

export interface Embedder {
  /** Model spec, stored per chunk as `embedding_model`. */
  readonly model: string;
  readonly dimensions: number;
  readonly maxBatchSize?: number | PromiseLike<number | undefined>;
  /** Returns one L2-normalised vector of length `dimensions` per text. Provider errors are thrown raw. */
  embed(
    texts: readonly string[],
    options?: EmbedOptions,
  ): Promise<{ vectors: number[][]; tokens: number }>;
}

export function l2Normalize(vector: readonly number[]): number[] {
  let sum = 0;
  for (const value of vector) sum += value * value;
  const norm = Math.sqrt(sum);
  if (!Number.isFinite(norm) || norm === 0)
    throw new InvalidEmbeddingError("invalid embedding norm");
  return vector.map((value) => value / norm);
}

export class InvalidEmbeddingError extends Error {}

// Only this module can vouch for an offline embedder or the original provider declaration.
const origins = new WeakMap<Embedder, ProviderConfig | "offline">();
export function embeddingOrigin(embedder: Embedder) {
  return origins.get(embedder);
}

export interface EmbedderConfig {
  /** `provider:modelId`, from `LLM_EMBEDDING_MODEL`. */
  model: string;
  /** From `LLM_EMBEDDING_DIMENSIONS`. Default 768. */
  dimensions?: number;
  providers: Readonly<Record<string, ProviderConfig>>;
  privacy: PrivacyConfig;
  /** Tests inject mock models here. */
  models?: ModelResolver;
}

/**
 * Real embedder (for example Gemini embeddings with `outputDimensionality`). Applies the training
 * guard at construction, disables SDK retries and normalises vectors because reduced-dimension
 * Gemini embeddings are not unit length.
 */
export function createEmbedder(config: EmbedderConfig): Embedder {
  const dimensions = config.dimensions ?? DEFAULT_EMBEDDING_DIMENSIONS;
  if (!Number.isSafeInteger(dimensions) || dimensions < 1)
    throw new Error("invalid embedding dimensions");
  const spec = config.model;
  const { provider } = parseModelSpec(spec);
  const providerConfig = config.providers[provider];
  if (!providerConfig) throw new Error(`embedding provider "${provider}" is not configured`);
  assertTrainingPolicy({
    providers: config.providers,
    privacy: config.privacy,
    specs: [config.model],
  });
  const models = config.models ?? createModelResolver(config.providers, config.privacy);
  checkResolver(models, config.providers, [spec]);
  const model = models.embeddingModel(spec);

  const embedder: Embedder = {
    model: spec,
    maxBatchSize: typeof model === "string" ? undefined : model.maxEmbeddingsPerCall,
    dimensions,
    async embed(texts, options = {}) {
      if (texts.length === 0) return { vectors: [], tokens: 0 };
      const purpose = options.purpose ?? "document";
      const telemetry = telemetryOptions("keel.llm.embed", {
        agent: options.telemetry?.agent ?? "knowledge",
        promptVersion: options.telemetry?.promptVersion ?? "embedding",
        model: spec,
        route: "embedding",
      });
      const result = await embedMany({
        model,
        values: [...texts],
        dimensions,
        maxRetries: 0,
        ...(options.signal === undefined ? {} : { abortSignal: options.signal }),
        ...(providerConfig.kind === "google"
          ? {
              providerOptions: {
                google: {
                  taskType: purpose === "query" ? "RETRIEVAL_QUERY" : "RETRIEVAL_DOCUMENT",
                },
              },
            }
          : {}),
        ...telemetry,
      });
      const vectors = result.embeddings.map((vector) => {
        if (vector.length !== dimensions) {
          throw new InvalidEmbeddingError(
            `embedding model ${spec} returned ${vector.length} dimensions, expected ${dimensions}`,
          );
        }
        return l2Normalize(vector);
      });
      // v7 reports NaN when a batch response omits usage.
      const tokens =
        Number.isSafeInteger(result.usage.tokens) && result.usage.tokens >= 0
          ? result.usage.tokens
          : texts.reduce((sum, text) => sum + estimateTokens(text), 0);
      return { vectors, tokens };
    },
  };
  origins.set(embedder, { ...providerConfig });
  return Object.freeze(embedder);
}

function fnv1a(text: string, seed: number): number {
  let hash = 0x811c9dc5 ^ seed;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * Deterministic offline embedder for tests and CI: feature hashing over lower-cased word tokens,
 * so texts sharing words have a positive cosine similarity. No network, no model.
 */
export function createFakeEmbedder(
  options: { dimensions?: number; model?: string } = {},
): Embedder {
  const dimensions = options.dimensions ?? DEFAULT_EMBEDDING_DIMENSIONS;
  const embedOne = (text: string): number[] => {
    const vector = new Array<number>(dimensions).fill(0);
    const tokens = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    for (const token of tokens) {
      const hash = fnv1a(token, 0);
      const index = hash % dimensions;
      vector[index] = (vector[index] ?? 0) + ((fnv1a(token, 1) & 1) === 0 ? 1 : -1);
    }
    if (tokens.length === 0) vector[fnv1a(text, 2) % dimensions] = 1;
    return l2Normalize(vector);
  };
  const embedder: Embedder = {
    model: options.model ?? "fake:hash-embedder",
    dimensions,
    async embed(texts) {
      const tokens = texts.reduce((total, text) => total + Math.ceil(text.length / 4), 0);
      return { vectors: texts.map(embedOne), tokens };
    },
  };
  origins.set(embedder, "offline");
  return Object.freeze(embedder);
}
