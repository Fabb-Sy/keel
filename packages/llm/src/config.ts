import { z } from "zod";
import { parseModelSpec } from "./model-spec.js";

/**
 * Configuration for `@keel/llm`. Model IDs are never hard-coded here: the composition root builds
 * this from `packages/config` (see `llmConfigFromEnv`).
 */

const modelSpec = z
  .string()
  .trim()
  .min(1)
  .refine((value) => {
    try {
      parseModelSpec(value);
      return true;
    } catch {
      return false;
    }
  }, 'must be "provider:modelId"');

export const providerConfigSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("google"),
    /** Free tiers may use prompts for training; declare it so the startup guard can act. */
    trainsOnData: z.boolean(),
    /** Omit to let the SDK read its default env variable. Never put secrets in files. */
    apiKey: z.string().min(1).optional(),
    baseURL: z.url().optional(),
  }),
  z.object({
    kind: z.literal("groq"),
    trainsOnData: z.boolean(),
    apiKey: z.string().min(1).optional(),
    baseURL: z.url().optional(),
  }),
  z.object({
    /** OpenAI-compatible endpoint, used for Ollama (`http://localhost:11434/v1`). */
    kind: z.literal("openai-compatible"),
    trainsOnData: z.boolean(),
    baseURL: z.url(),
    apiKey: z.string().min(1).optional(),
  }),
]);
export type ProviderConfig = z.infer<typeof providerConfigSchema>;

export const privacyConfigSchema = z.object({
  dataClass: z.enum(["synthetic", "real"]),
  allowTrainingProviders: z.boolean(),
  whatsappMode: z.enum(["test", "production"]).default("test"),
});
export type PrivacyConfig = z.infer<typeof privacyConfigSchema>;

export const priceSchema = z.object({
  /** USD per million input tokens. Free tiers are 0. */
  inputUsdPerMillion: z.number().nonnegative().default(0),
  /** USD per million output tokens. Free tiers are 0. */
  outputUsdPerMillion: z.number().nonnegative().default(0),
});
export type Price = z.infer<typeof priceSchema>;

export const dailyCapsSchema = z.object({
  requests: z.number().int().positive(),
  tokens: z.number().int().positive(),
});
export type DailyCaps = z.infer<typeof dailyCapsSchema>;

export const llmConfigSchema = z.object({
  providers: z.record(z.string().min(1), providerConfigSchema),
  routes: z.object({
    primary: modelSpec,
    /** One fallback route, used only on transient failure of the primary. */
    fallback: modelSpec.optional(),
  }),
  timeouts: z
    .object({
      attemptMs: z.number().int().positive().default(12_000),
      totalMs: z.number().int().positive().default(25_000),
    })
    .default({ attemptMs: 12_000, totalMs: 25_000 }),
  breaker: z
    .object({
      failureThreshold: z.number().int().positive().default(5),
      openMs: z.number().int().positive().default(60_000),
    })
    .default({ failureThreshold: 5, openMs: 60_000 }),
  generation: z
    .object({
      maxOutputTokens: z.number().int().positive().default(1024),
      temperature: z.number().min(0).max(2).default(0),
    })
    .default({ maxOutputTokens: 1024, temperature: 0 }),
  budgets: z.object({
    /** Split the measured daily cap between traffic sources in the composition root. */
    slicePercent: z
      .object({
        web: z.int().nonnegative(),
        messaging: z.int().nonnegative(),
        background: z.int().nonnegative(),
        reserve: z.int().nonnegative(),
      })
      .refine((p) => p.web + p.messaging + p.background + p.reserve === 100)
      .optional(),
    /** Caps for agents without their own entry. */
    defaultCaps: dailyCapsSchema,
    perAgent: z.record(z.string().min(1), dailyCapsSchema).default({}),
    /** Share of a cap at which `softLimitReached` is reported. */
    softLimitRatio: z.number().gt(0).lte(1).default(0.8),
    /** The budget day starts at midnight in this zone (Google resets free quotas at midnight Pacific). */
    timeZone: z.string().min(1).default("America/Los_Angeles"),
  }),
  /** Keyed by model spec (`provider:modelId`). Missing entries cost 0. */
  prices: z.record(z.string().min(1), priceSchema).default({}),
  privacy: privacyConfigSchema,
});

export type LlmConfigInput = z.input<typeof llmConfigSchema>;
export type LlmConfig = z.output<typeof llmConfigSchema>;

export function parseLlmConfig(input: LlmConfigInput): LlmConfig {
  const config = llmConfigSchema.parse(input);
  for (const spec of [config.routes.primary, config.routes.fallback]) {
    if (spec === undefined) continue;
    const { provider } = parseModelSpec(spec);
    if (!Object.hasOwn(config.providers, provider)) {
      throw new Error(`route "${spec}" uses provider "${provider}", which is not configured`);
    }
  }
  // Materialise the same slice keys for both the in-memory and injected SQL budget stores.
  const { slicePercent, defaultCaps } = config.budgets;
  if (slicePercent) {
    config.budgets.perAgent = Object.fromEntries(
      Object.entries(slicePercent).map(([slice, percent]) => [
        slice,
        {
          requests: Math.floor((defaultCaps.requests * percent) / 100),
          tokens: Math.floor((defaultCaps.tokens * percent) / 100),
        },
      ]),
    );
  }
  return config;
}
