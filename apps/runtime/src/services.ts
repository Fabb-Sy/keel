import {
  createTelegramChannel,
  createWhatsAppChannel,
  type TelegramChannel,
  type WebChatChannel,
  type WhatsAppChannel,
} from "@keel/channels";
import type { Config } from "@keel/config";
import type { ChannelKind } from "@keel/core";
import type { DbClient } from "@keel/db";
import {
  agentOutboundFlag,
  createCostEntriesRepo,
  createPgBudgetStore,
  createRuntimeFlagsCache,
  createRuntimeFlagsRepo,
  OUTBOUND_FLAG,
  type PgBudgetStore,
  type RuntimeFlagsCache,
} from "@keel/db/repos";
import {
  createLlm,
  type Llm,
  type LlmCallRecord,
  llmConfigFromEnv,
  parseLlmConfig,
  parseModelSpec,
} from "@keel/llm";
import type { Logger } from "@keel/observability";
import { createChannelsFromEnv } from "./roles/api/channels.js";
import { type ApiEnv, parseApiEnv } from "./roles/api/env.js";
import {
  type ChannelRegistry,
  createCannedAgentRunner,
  createLogNotifier,
  createSendFetch,
  type WorkerServices,
} from "./roles/worker/index.js";

/** Shared adapters built once by the composition root and handed to every role. */
export interface RuntimeServices {
  /** Channel adapters, shared by intake (verify, web chat SSE) and the worker (send). */
  channels: ChannelRegistry & {
    web?: WebChatChannel;
    telegram?: TelegramChannel;
    whatsapp?: WhatsAppChannel;
  };
  flags: RuntimeFlagsCache;
  /** Persistent per-slice LLM budget (RND 3.5) over `app.usage_counters`. */
  budget: PgBudgetStore;
  /** `undefined` until a provider key is configured; agents are not wired yet either. */
  llm: Llm | undefined;
  worker: WorkerServices;
}

/** Budget slice that pays for an agent's proactive sends, matching `@keel/llm` slicing. */
function proactiveSlice(agent: string, channel: ChannelKind): string {
  if (channel === "web") return "web";
  return ["sales", "sales-follow-up", "retention"].includes(agent) ? "background" : "messaging";
}

/**
 * Channel adapters, built once and shared by the api role (verify, web chat SSE) and the worker
 * (send). `createChannelsFromEnv` validates partial configuration and applies the web chat client
 * address header; Telegram and WhatsApp are then rebuilt with the send `fetch` that carries the
 * 5 s connect / 10 s response split (RND 6.2).
 * TODO(api): accept a `fetch` option in `createChannelsFromEnv` and drop the rebuild here.
 */
function buildChannels(config: Config, apiEnv: ApiEnv, db: DbClient): RuntimeServices["channels"] {
  const base = createChannelsFromEnv(config, apiEnv);
  const sendFetch = createSendFetch();
  const channels: RuntimeServices["channels"] = {};
  if (base.webChat) channels.web = base.webChat;
  if (base.telegram && config.TELEGRAM_BOT_TOKEN) {
    channels.telegram = createTelegramChannel({
      botToken: config.TELEGRAM_BOT_TOKEN,
      secretToken: apiEnv.TELEGRAM_WEBHOOK_SECRET ?? "",
      callbackSecret: apiEnv.TELEGRAM_CALLBACK_SECRET ?? "",
      fetch: sendFetch,
    });
  }
  if (
    base.whatsapp &&
    config.WHATSAPP_ACCESS_TOKEN &&
    config.WHATSAPP_PHONE_NUMBER_ID &&
    config.WHATSAPP_APP_SECRET
  ) {
    channels.whatsapp = createWhatsAppChannel({
      // Require the original provider timestamp. A delayed webhook
      // must never reopen a closed window based on its local arrival time.
      lastInboundAt: async (chatId) => {
        const [row] = await db.sql<{ last: Date | string | null }[]>`
          select max(least(received_at, (payload->>'providerReceivedAt')::timestamptz)) as last
          from app.inbox_events
          where channel = 'whatsapp' and account_id = ${config.WHATSAPP_PHONE_NUMBER_ID ?? ""}
            and chat_id = ${chatId} and received_at <= now()
            and payload->>'providerReceivedAt' is not null`;
        return row?.last ? new Date(row.last) : null;
      },
      accessToken: config.WHATSAPP_ACCESS_TOKEN,
      phoneNumberId: config.WHATSAPP_PHONE_NUMBER_ID,
      appSecret: config.WHATSAPP_APP_SECRET,
      ...(config.WHATSAPP_VERIFY_TOKEN ? { verifyToken: config.WHATSAPP_VERIFY_TOKEN } : {}),
      fetch: sendFetch,
    });
  }
  return channels;
}

/**
 * Composes config → db-backed flags and budget → llm → channels → worker collaborators. Pure
 * wiring: nothing here opens a network connection to a provider.
 */
export function createRuntimeServices(input: {
  config: Config;
  logger: Logger;
  db: DbClient;
  env?: Record<string, string | undefined>;
}): RuntimeServices {
  const { config, logger, db } = input;
  const apiEnv = parseApiEnv(input.env ?? process.env);

  const repo = createRuntimeFlagsRepo({ sql: db.sql });
  const flags = createRuntimeFlagsCache({
    repo,
    envOutboundEnabled: config.OUTBOUND_ENABLED,
    ttlMs: apiEnv.RUNTIME_FLAGS_CACHE_TTL_MS,
  });

  // The parsed slice policy (35/40/15/10 of the measured daily cap) drives the persistent store,
  // so every process shares one atomic budget per slice (LLM QA, RND 3.5).
  const { llm: llmInput } = llmConfigFromEnv(config);
  const budget = createPgBudgetStore({ db: db.db, policy: parseLlmConfig(llmInput).budgets });

  const providerConfigured =
    config.GOOGLE_GENERATIVE_AI_API_KEY !== undefined ||
    config.GROQ_API_KEY !== undefined ||
    config.OLLAMA_BASE_URL !== undefined;
  let llm: Llm | undefined;
  if (providerConfigured) {
    const costs = createCostEntriesRepo({ db: db.db });
    const llmLogger = logger.child({ component: "llm" });
    const record = (entry: LlmCallRecord) => {
      const spec = entry.servedModel ?? entry.requestedModel;
      costs
        .record({
          agent: entry.agent,
          provider: parseModelSpec(entry.requestedModel).provider,
          model: spec,
          purpose: entry.operation,
          outcome: entry.outcome,
          promptVersion: entry.promptVersion,
          inputTokens: entry.inputTokens,
          outputTokens: entry.outputTokens,
          costMicros: entry.costMicros,
          latencyMs: entry.latencyMs,
          traceId: entry.traceId ?? null,
        })
        .catch(() => llmLogger.warn("cost ledger write failed"));
    };
    llm = createLlm({
      config: llmInput,
      budget,
      onCall: record,
      onModelMismatch: (entry) =>
        llmLogger.error(
          { requested: entry.requestedModel, served: entry.servedModel },
          "provider served a different model; route marked unqualified",
        ),
    });
  }

  const channels = buildChannels(config, apiEnv, db);
  const worker: WorkerServices = {
    channels,
    // TODO(agents): replace with the `packages/agents` runner bound to `llm.forChannel(channel)`.
    agentRunner: createCannedAgentRunner(),
    // TODO(telegram staff chat): send staff alerts to the staff chat instead of the log.
    notifier: createLogNotifier(logger.child({ component: "staff-alerts" })),
    flags: {
      // A cached snapshot can predate the claim, including across processes.
      async outboundEnabled(agent) {
        if (!config.OUTBOUND_ENABLED || !agent) return false;
        const names = [OUTBOUND_FLAG, agentOutboundFlag(agent)];
        return (await repo.list()).every(
          (flag) => !names.includes(flag.name) || flag.value === true,
        );
      },
      isDraining: () => flags.isDraining(),
    },
    budgetExhausted: async ({ agent, channel }) =>
      (await budget.status(proactiveSlice(agent, channel))).hardLimitReached,
  };

  return { channels, flags, budget, llm, worker };
}
