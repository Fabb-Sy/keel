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
/**
 * Minimum fused retrieval score a knowledge hit needs to count as evidence (FR-17). `0` matches
 * the support agent's default: any positive score. Reciprocal rank fusion scores are small (at
 * most about 0.033 with k = 60), so tune this against the eval suite, not by intuition.
 */
export const DEFAULT_KB_MIN_SCORE = 0;

const optionalString = z
  .string()
  .trim()
  .transform((value) => (value === "" ? undefined : value))
  .optional();

const optionalUrl = optionalString.pipe(z.url().optional());

const modelId = z
  .string()
  .trim()
  .min(1)
  .refine((id) => !/-latest$/i.test(id), "use an exact model ID");

const singleAccount = optionalString.pipe(
  z
    .string()
    .regex(/^[^,;\s]+$/, "configure only one account per channel")
    .optional(),
);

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
    KEEL_PROFILE: z.enum(["local-docker", "edge-termux", "vps-docker"]).optional(),
    KEEL_RELEASE: z.string().trim().min(1).optional(),
    PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
    DATABASE_URL: z
      .string({ error: "is required (postgres://user:password@host:5432/db)" })
      .trim()
      .regex(/^postgres(ql)?:\/\//, "must be a postgres:// connection URL")
      .refine((url) => URL.canParse(url) && new URL(url).hostname !== "", "invalid database host"),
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
    LLM_DAILY_REQUEST_BUDGET: optionalString.pipe(
      z.coerce.number<string>().int().positive().optional(),
    ),
    LLM_EMBEDDING_MODEL: modelId.default(DEFAULT_EMBEDDING_MODEL),
    LLM_EMBEDDING_DIMENSIONS: z.coerce
      .number()
      .int()
      .refine(
        (size) => size === DEFAULT_EMBEDDING_DIMENSIONS,
        "must match the 768-dimensional database schema",
      )
      .default(DEFAULT_EMBEDDING_DIMENSIONS),
    GOOGLE_GENERATIVE_AI_API_KEY: optionalString,
    GROQ_API_KEY: optionalString,
    OLLAMA_BASE_URL: optionalUrl,
    KB_VECTOR_BACKEND: z.enum(["pgvector", "memory"]).default("pgvector"),
    KB_MIN_SCORE: optionalString.pipe(
      z
        .string()
        .regex(/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i)
        .transform(Number)
        .pipe(z.number().min(0).max(1))
        .default(DEFAULT_KB_MIN_SCORE),
    ),

    OTEL_EXPORTER_OTLP_ENDPOINT: optionalUrl,
    HEALTHCHECKS_PING_URL: optionalUrl,

    TELEGRAM_BOT_TOKEN: singleAccount,
    /** Staff alerts (handoffs, unknown sends) go here when the bot token is also set. */
    TELEGRAM_STAFF_CHAT_ID: optionalString.pipe(
      z
        .string()
        .regex(
          /^(-?[1-9]\d{0,15}|@[A-Za-z][A-Za-z0-9_]{4,31})$/,
          "must be a numeric chat id or @channel",
        )
        .refine(
          (value) => value.startsWith("@") || Math.abs(Number(value)) < 2 ** 52,
          "chat id exceeds 52 bits",
        )
        .optional(),
    ),

    WHATSAPP_MODE: z.enum(["test", "production"]).default("test"),
    WHATSAPP_ACCESS_TOKEN: optionalString,
    WHATSAPP_PHONE_NUMBER_ID: singleAccount,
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
    const deployed =
      env.NODE_ENV === "production" ||
      env.KEEL_PROFILE === "edge-termux" ||
      env.KEEL_PROFILE === "vps-docker";
    if (deployed && !env.KEEL_RELEASE) {
      ctx.addIssue({
        code: "custom",
        path: ["KEEL_RELEASE"],
        message: "is required for deployed runtimes",
      });
    }
    if (deployed && !env.LOG_PSEUDONYM_KEY) {
      ctx.addIssue({
        code: "custom",
        path: ["LOG_PSEUDONYM_KEY"],
        message: "is required for deployed runtimes (stable log pseudonyms)",
      });
    }
  })
  .transform((env) => ({ ...env, KEEL_RELEASE: env.KEEL_RELEASE ?? "dev" }));

export type Config = z.output<typeof envSchema>;
