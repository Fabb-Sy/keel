import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { createRuntimeFlagsRepo } from "@keel/db/repos";
import type { Hono } from "hono";
import type { RoleContext, RoleHandle } from "../types.js";
import { createAdminApp } from "./admin.js";
import { createApiApp } from "./app.js";
import type { RuntimeChannels } from "./channels.js";
import { type ApiEnv, parseApiEnv } from "./env.js";
import { createIntake } from "./intake.js";

export { type AdminAppDeps, createAdminApp } from "./admin.js";
export { type ApiAppDeps, createApiApp } from "./app.js";
export { createChannelsFromEnv, type RuntimeChannels } from "./channels.js";
export { type ApiEnv, apiEnvSchema, parseApiEnv } from "./env.js";
export { createIntake, type Intake, type IntakeOutcome } from "./intake.js";
export { type RelayDeps, type RelayResult, runRelay } from "./relay.js";
export {
  CHAT_QUEUE,
  CHAT_TURN_WORKFLOW,
  type ChatTurnInput,
  chatTurnWorkflowId,
  PENDING_QUEUE,
  PENDING_TRANSITION_WORKFLOW,
  type PendingTransition,
  type PendingTransitionInput,
  pendingTransitionWorkflowId,
} from "./workflows.js";

/** The admin API never listens beyond loopback. */
export const ADMIN_HOST = "127.0.0.1";

export interface ApiRoleOptions {
  /** Environment for the api role settings (defaults to `process.env`). */
  env?: Record<string, string | undefined>;
  /**
   * Overrides the adapters. By default the role uses `ctx.services.channels`, the instances the
   * worker sends through (the web chat SSE subscribers live in memory, so both must share one).
   */
  channels?: RuntimeChannels;
}

export interface ApiRoleHandle extends RoleHandle {
  /** Address the public API listens on. */
  address: AddressInfo;
  /** Address of the admin API, when `ADMIN_TOKEN` is set. */
  adminAddress?: AddressInfo;
  channels: RuntimeChannels;
}

async function listen(
  app: Hono,
  hostname: string,
  port: number,
): Promise<{ server: ReturnType<typeof serve>; address: AddressInfo }> {
  return new Promise((resolve, reject) => {
    const instance = serve({ fetch: app.fetch, port, hostname }, (info) =>
      resolve({ server: instance, address: info }),
    );
    instance.once("error", reject);
  });
}

async function close(server: ReturnType<typeof serve>): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    // Drop idle keep-alive sockets so close() does not wait for clients.
    if ("closeIdleConnections" in server) server.closeIdleConnections();
  });
}

export async function startApiRole(
  ctx: RoleContext,
  options: ApiRoleOptions = {},
): Promise<ApiRoleHandle> {
  const logger = ctx.logger.child({ role: "api" });
  const env: ApiEnv = parseApiEnv(options.env ?? process.env);
  const shared = ctx.services.channels;
  const channels: RuntimeChannels = options.channels ?? {
    ...(shared.telegram ? { telegram: shared.telegram } : {}),
    ...(shared.whatsapp ? { whatsapp: shared.whatsapp } : {}),
    ...(shared.web ? { webChat: shared.web } : {}),
  };
  const release = ctx.config.KEEL_RELEASE;
  const { sql } = ctx.db;

  const flags = createRuntimeFlagsRepo({ sql });
  await flags.ensureDefaults(release);
  // Only an explicit undrain may enqueue held rows after the release health gate (QA #26).
  if (await flags.isDraining()) {
    logger.warn("drain flag is set at startup, staying drained until POST /admin/undrain");
  }
  const flagsCache = ctx.services.flags;
  const shutdown = new AbortController();

  const intake = createIntake({
    sql,
    release,
    staffTelegramUserIds: new Set(env.STAFF_TELEGRAM_USER_IDS),
  });

  const app = createApiApp({
    db: ctx.db,
    release,
    isReady: ctx.isReady,
    ...(channels.telegram || channels.whatsapp
      ? {
          webhooks: {
            intake,
            logger,
            ...(channels.telegram ? { telegram: channels.telegram } : {}),
            ...(channels.whatsapp ? { whatsapp: channels.whatsapp } : {}),
          },
        }
      : {}),
    ...(channels.webChat && env.WEBCHAT_SESSION_SECRET
      ? {
          webChat: {
            channel: channels.webChat,
            shutdown: shutdown.signal,
            intake,
            sql,
            counterKey: env.WEBCHAT_SESSION_SECRET,
            logger,
            options: {
              messagesPerMinute: env.WEBCHAT_MESSAGES_PER_MINUTE,
              turnsPerSession: env.WEBCHAT_TURNS_PER_SESSION,
              maxActiveSessions: env.WEBCHAT_MAX_ACTIVE_SESSIONS,
              sessionsPerIpPerDay: env.WEBCHAT_SESSIONS_PER_IP_PER_DAY,
              turnsPerIpPerDay: env.WEBCHAT_TURNS_PER_IP_PER_DAY,
              globalMessagesPerMinute: env.WEBCHAT_GLOBAL_MESSAGES_PER_MINUTE,
              ...(env.WEBCHAT_CLIENT_IP_HEADER
                ? { clientIpHeader: env.WEBCHAT_CLIENT_IP_HEADER }
                : {}),
              ...(env.WEBCHAT_ALLOWED_ORIGIN ? { allowedOrigin: env.WEBCHAT_ALLOWED_ORIGIN } : {}),
            },
          },
        }
      : {}),
  });

  const main = await listen(app, env.HOST, ctx.config.PORT);
  logger.info({ host: env.HOST, port: main.address.port }, "api role listening");

  let admin: Awaited<ReturnType<typeof listen>> | undefined;
  if (env.ADMIN_TOKEN) {
    try {
      admin = await listen(
        createAdminApp({ sql, release, token: env.ADMIN_TOKEN, logger, flagsCache }),
        ADMIN_HOST,
        env.ADMIN_PORT,
      );
    } catch (error) {
      shutdown.abort();
      await close(main.server);
      throw error;
    }
    logger.info({ host: ADMIN_HOST, port: admin.address.port }, "admin api listening");
  } else {
    logger.warn("ADMIN_TOKEN is not set: admin API disabled");
  }

  let stopped = false;
  return {
    name: "api",
    address: main.address,
    ...(admin ? { adminAddress: admin.address } : {}),
    channels,
    stop: async () => {
      if (stopped) return;
      stopped = true;
      shutdown.abort();
      await Promise.all([close(main.server), admin ? close(admin.server) : Promise.resolve()]);
      logger.info("api role stopped");
    },
  };
}
