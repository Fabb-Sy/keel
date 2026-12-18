import { z } from "zod";

export const ROLES = ["api", "worker", "mcp"] as const;
export type Role = (typeof ROLES)[number];

/**
 * Default model IDs (RND section 3.5). Never hard-code a model anywhere else; read it from the
 * parsed config so a retired or rerouted model is a config change, not a code change.
 */
export const DEFAULT_LLM_MODEL = "gemini-3.5-flash-lite";
export const DEFAULT_LLM_FALLBACK_PROVIDER = "groq";
export const DEFAULT_LLM_FALLBACK_MODEL = "llama-3.3-70b-versatile";
export const DEFAULT_LLM_LOCAL_MODEL = "qwen3:4b";
export const DEFAULT_EMBEDDING_MODEL = "gemini-embedding-001";
export const DEFAULT_EMBEDDING_DIMENSIONS = 768;

const optionalString = z
  .string()
  .trim()
  .transform((value) => (value === "" ? undefined : value))
  .optional();

const optionalUrl = optionalString.pipe(z.url().optional());

const modelId = z.string().trim().min(1);

const bool = z.stringbool({
  truthy: ["true", "1", "yes", "on"],
  falsy: ["false", "0", "no", "off"],
});

const roles = z
  .string()
  .trim()
  .min(1, "must list at least one role")
  .transform((value) => value.split(",").map((role) => role.trim()))
  .pipe(
    z
      .array(z.enum(ROLES, { error: () => `each role must be one of: ${ROLES.join(", ")}` }))
      .min(1)
      .transform((list) => [...new Set(list)]),
  );

export const envSchema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    KEEL_ROLES: roles.default(["api", "worker", "mcp"]),
    KEEL_RELEASE: z.string().trim().min(1).default("dev"),
    PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
    DATABASE_URL: z
      .string({ error: "is required (postgres://user:password@host:5432/db)" })
      .trim()
      .regex(/^postgres(ql)?:\/\//, "must be a postgres:// connection URL"),
    LOG_LEVEL: z
      .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
      .default("info"),
    LOG_PSEUDONYM_KEY: optionalString.pipe(
      z.string().min(32, "must be at least 32 characters").optional(),
    ),

    PRIVACY_DATA_CLASS: z.enum(["synthetic", "real"]).default("synthetic"),
    LLM_ALLOW_TRAINING_PROVIDERS: bool.default(false),
    OUTBOUND_ENABLED: bool.default(false),

    LLM_DEFAULT_MODEL: modelId.default(DEFAULT_LLM_MODEL),
    LLM_ROUTER_MODEL: modelId.default(DEFAULT_LLM_MODEL),
    LLM_FALLBACK_PROVIDER: modelId.default(DEFAULT_LLM_FALLBACK_PROVIDER),
    LLM_FALLBACK_MODEL: modelId.default(DEFAULT_LLM_FALLBACK_MODEL),
    LLM_LOCAL_MODEL: modelId.default(DEFAULT_LLM_LOCAL_MODEL),
    LLM_DAILY_REQUEST_BUDGET: z.coerce.number().int().positive().optional(),
    LLM_EMBEDDING_MODEL: modelId.default(DEFAULT_EMBEDDING_MODEL),
    LLM_EMBEDDING_DIMENSIONS: z.coerce
      .number()
      .int()
      .positive()
      .max(4096)
      .default(DEFAULT_EMBEDDING_DIMENSIONS),
    GOOGLE_GENERATIVE_AI_API_KEY: optionalString,
    GROQ_API_KEY: optionalString,
    OLLAMA_BASE_URL: optionalUrl,
    KB_VECTOR_BACKEND: z.enum(["pgvector", "memory"]).default("pgvector"),

    OTEL_EXPORTER_OTLP_ENDPOINT: optionalUrl,
    HEALTHCHECKS_PING_URL: optionalUrl,

    TELEGRAM_BOT_TOKEN: optionalString,

    WHATSAPP_MODE: z.enum(["test", "production"]).default("test"),
    WHATSAPP_ACCESS_TOKEN: optionalString,
    WHATSAPP_PHONE_NUMBER_ID: optionalString,
    WHATSAPP_APP_SECRET: optionalString,
    WHATSAPP_VERIFY_TOKEN: optionalString,
  })
  .superRefine((env, ctx) => {
    if (env.LLM_ALLOW_TRAINING_PROVIDERS && env.PRIVACY_DATA_CLASS === "real") {
      ctx.addIssue({
        code: "custom",
        path: ["LLM_ALLOW_TRAINING_PROVIDERS"],
        message:
          "must be false when PRIVACY_DATA_CLASS=real (free tiers may train on real personal data)",
      });
    }
    if (env.LLM_ALLOW_TRAINING_PROVIDERS && env.WHATSAPP_MODE === "production") {
      ctx.addIssue({
        code: "custom",
        path: ["LLM_ALLOW_TRAINING_PROVIDERS"],
        message: "must be false when WHATSAPP_MODE=production",
      });
    }
    if (
      env.NODE_ENV === "production" &&
      env.PRIVACY_DATA_CLASS === "real" &&
      !env.LOG_PSEUDONYM_KEY
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["LOG_PSEUDONYM_KEY"],
        message: "is required in production with PRIVACY_DATA_CLASS=real (stable log pseudonyms)",
      });
    }
  });

export type Config = z.output<typeof envSchema>;
