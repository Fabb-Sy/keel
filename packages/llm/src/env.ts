import type { LlmConfigInput, ProviderConfig } from "./config.js";

/**
 * The subset of the parsed `@keel/config` env that `@keel/llm` reads (RND v2.1 names). Typed
 * structurally so this package does not depend on the config package.
 */
export interface LlmEnv {
  PRIVACY_DATA_CLASS: "synthetic" | "real";
  LLM_ALLOW_TRAINING_PROVIDERS: boolean;
  WHATSAPP_MODE?: "test" | "production";
  /** `provider:modelId`, or a bare Google model ID. */
  LLM_DEFAULT_MODEL: string;
  /** Provider name for the fallback route, such as `groq`. */
  LLM_FALLBACK_PROVIDER?: string;
  LLM_FALLBACK_MODEL?: string;
  LLM_DAILY_REQUEST_BUDGET?: number;
  LLM_EMBEDDING_MODEL: string;
  LLM_EMBEDDING_DIMENSIONS: number;
  GOOGLE_GENERATIVE_AI_API_KEY?: string;
  GROQ_API_KEY?: string;
  OLLAMA_BASE_URL?: string;
}

/** Built-in provider names. Google's free tier may train on prompts; paid usage does not. */
export const KNOWN_PROVIDERS = ["google", "groq", "ollama"] as const;

const DEFAULT_OLLAMA_BASE_URL = "http://localhost:11434/v1";

/** Adds the `google:` prefix to a bare model ID; keeps `provider:modelId` as is. */
export function qualifyModel(model: string, defaultProvider = "google"): string {
  const prefix = model.split(":", 1)[0] ?? "";
  return (KNOWN_PROVIDERS as readonly string[]).includes(prefix)
    ? model
    : `${defaultProvider}:${model}`;
}

export interface LlmEnvOptions {
  /**
   * Whether each provider may train on prompts. Defaults: Google true (free tier terms), Groq
   * false, Ollama false (local). Set Google to false once Cloud Billing makes it a paid service.
   */
  trainsOnData?: Partial<Record<(typeof KNOWN_PROVIDERS)[number], boolean>>;
  /** Default daily token cap per agent. */
  dailyTokenBudget?: number;
}

/** Builds `LlmConfigInput` and the embedder settings from env. Model IDs come only from env. */
export function llmConfigFromEnv(
  env: LlmEnv,
  options: LlmEnvOptions = {},
): { llm: LlmConfigInput; embedding: { model: string; dimensions: number } } {
  const endpoint = new URL(env.OLLAMA_BASE_URL ?? DEFAULT_OLLAMA_BASE_URL);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname);
  const trains = { google: true, groq: false, ollama: !local, ...options.trainsOnData };
  const providers: Record<string, ProviderConfig> = {
    google: {
      kind: "google",
      trainsOnData: trains.google,
      ...(env.GOOGLE_GENERATIVE_AI_API_KEY ? { apiKey: env.GOOGLE_GENERATIVE_AI_API_KEY } : {}),
    },
    groq: {
      kind: "groq",
      trainsOnData: trains.groq,
      ...(env.GROQ_API_KEY ? { apiKey: env.GROQ_API_KEY } : {}),
    },
    ollama: {
      kind: "openai-compatible",
      trainsOnData: trains.ollama,
      baseURL: env.OLLAMA_BASE_URL ?? DEFAULT_OLLAMA_BASE_URL,
    },
  };
  const fallback =
    env.LLM_FALLBACK_MODEL === undefined
      ? undefined
      : qualifyModel(env.LLM_FALLBACK_MODEL, env.LLM_FALLBACK_PROVIDER ?? "google");
  const dailyRequests = env.LLM_DAILY_REQUEST_BUDGET ?? 1000;
  return {
    llm: {
      providers,
      routes: {
        primary: qualifyModel(env.LLM_DEFAULT_MODEL),
        ...(fallback === undefined ? {} : { fallback }),
      },
      budgets: {
        slicePercent: { web: 35, messaging: 40, background: 15, reserve: 10 },
        defaultCaps: { requests: dailyRequests, tokens: options.dailyTokenBudget ?? 2_000_000 },
      },
      privacy: {
        dataClass: env.PRIVACY_DATA_CLASS,
        allowTrainingProviders: env.LLM_ALLOW_TRAINING_PROVIDERS,
        whatsappMode: env.WHATSAPP_MODE ?? "test",
      },
    },
    embedding: {
      model: qualifyModel(env.LLM_EMBEDDING_MODEL),
      dimensions: env.LLM_EMBEDDING_DIMENSIONS,
    },
  };
}
