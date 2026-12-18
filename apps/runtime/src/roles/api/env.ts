import { z } from "zod";

const optionalString = z
  .string()
  .trim()
  .transform((value) => (value === "" ? undefined : value))
  .optional();

const positiveInt = (fallback: number) => z.coerce.number().int().positive().default(fallback);

const userIds = z
  .string()
  .trim()
  .default("")
  .transform((value) =>
    value
      .split(",")
      .map((id) => id.trim())
      .filter((id) => id.length > 0),
  )
  .pipe(z.array(z.string().regex(/^\d+$/, "must be numeric Telegram user ids")));

/**
 * Settings only the api role reads. They are parsed here, at the role boundary, until they move
 * into `@keel/config`. Names follow RND 6.8 (`WEBCHAT_*`). Secrets come from the environment only.
 */
export const apiEnvSchema = z
  .object({
    /** Bind address of the public API. Loopback by default (RND 6.9); the image sets 0.0.0.0. */
    HOST: z.string().trim().min(1).default("127.0.0.1"),
    /** Admin API port (0 picks a free port). The admin API always binds to 127.0.0.1. */
    ADMIN_PORT: z.coerce.number().int().min(0).max(65_535).default(3001),
    /** Bearer token for the admin API. Unset disables the admin API. */
    ADMIN_TOKEN: optionalString.pipe(
      z.string().min(32, "must be at least 32 characters").optional(),
    ),

    TELEGRAM_WEBHOOK_SECRET: optionalString,
    /** Signs inline keyboard callback data; must differ from the webhook secret. */
    TELEGRAM_CALLBACK_SECRET: optionalString,
    STAFF_TELEGRAM_USER_IDS: userIds,

    /** HMAC key for web chat session tokens. Unset disables the web chat. */
    WEBCHAT_SESSION_SECRET: optionalString,
    /** Public origin of the web chat, for the `Origin` check (RND 6.8). */
    WEBCHAT_ALLOWED_ORIGIN: optionalString.pipe(z.url().optional()),
    /**
     * Header the trusted ingress sets with the client address, for example `x-forwarded-for`.
     * The last hop is used, never the leftmost client-supplied value. Unset: the per-IP session
     * limit becomes a global limit.
     */
    WEBCHAT_CLIENT_IP_HEADER: optionalString,
    WEBCHAT_MESSAGES_PER_MINUTE: positiveInt(6),
    WEBCHAT_TURNS_PER_SESSION: positiveInt(20),
    WEBCHAT_MAX_ACTIVE_SESSIONS: positiveInt(20),
    WEBCHAT_SESSIONS_PER_IP_PER_DAY: positiveInt(5),
    WEBCHAT_TURNS_PER_IP_PER_DAY: positiveInt(40),
    /**
     * Web chat messages per minute across all sessions. Keep it at about a third of the measured
     * model RPM so Telegram and WhatsApp keep most of the per-minute capacity (QA #31).
     */
    WEBCHAT_GLOBAL_MESSAGES_PER_MINUTE: positiveInt(5),

    /** Lifetime of the cached runtime flag snapshot. */
    RUNTIME_FLAGS_CACHE_TTL_MS: positiveInt(5_000),
  })
  .superRefine((env, ctx) => {
    if (
      env.TELEGRAM_CALLBACK_SECRET !== undefined &&
      env.TELEGRAM_CALLBACK_SECRET === env.TELEGRAM_WEBHOOK_SECRET
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["TELEGRAM_CALLBACK_SECRET"],
        message: "must differ from TELEGRAM_WEBHOOK_SECRET",
      });
    }
  });

export type ApiEnv = z.output<typeof apiEnvSchema>;

/** Parses the api role settings; throws a readable error listing every problem. */
export function parseApiEnv(env: Record<string, string | undefined>): ApiEnv {
  const result = apiEnvSchema.safeParse(env);
  if (result.success) return result.data;
  const issues = result.error.issues.map(
    (issue) => `  - ${issue.path.join(".")}: ${issue.message}`,
  );
  throw new Error(`Invalid api role configuration:\n${issues.join("\n")}`);
}
