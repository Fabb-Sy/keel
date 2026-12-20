import {
  createTelegramChannel,
  createWhatsAppChannel,
  type TelegramChannel,
  type WebChatChannel,
  type WhatsAppChannel,
} from "@keel/channels";
import type { Config } from "@keel/config";
import type { ChannelKind, LlmPort } from "@keel/core";
import type { DbClient } from "@keel/db";
import {
  agentOutboundFlag,
  createCostEntriesRepo,
  createPgBudgetStore,
  createRuntimeFlagsCache,
  createRuntimeFlagsRepo,
  createStudentDirectory,
  OUTBOUND_FLAG,
  type PgBudgetStore,
  type RuntimeFlagsCache,
} from "@keel/db/repos";
import {
  createDrizzleExecutor,
  createKnowledgeService,
  createPostgresKnowledgeStore,
  type KnowledgeService,
} from "@keel/knowledge";
import {
  createEmbedder,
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
  type AgentRunner,
  type ChannelRegistry,
  createLogNotifier,
  createOfflineLlm,
  createSendFetch,
  createSupportAgentRunner,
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
  /** `undefined` until a provider is configured; the worker then answers with the canned runner. */
  llm: Llm | undefined;
  worker: WorkerServices;
}

/** Budget slice that pays for an agent's proactive sends, matching `@keel/llm` slicing. */
function proactiveSlice(agent: string, channel: ChannelKind): string {
  if (channel === "web") return "web";
  return ["sales", "sales-follow-up", "retention"].includes(agent) ? "background" : "messaging";
}

const PROVIDER_SETTING = {
  google: "GOOGLE_GENERATIVE_AI_API_KEY",
  groq: "GROQ_API_KEY",
  ollama: "OLLAMA_BASE_URL",
} as const satisfies Record<string, keyof Config>;

function providerKeyConfigured(config: Config, provider: string): boolean {
  const setting = PROVIDER_SETTING[provider as keyof typeof PROVIDER_SETTING];
  return setting !== undefined && config[setting] !== undefined;
}

/** Keep query embedding on the same channel budget and cost ledger as generation. */
function buildKnowledge(config: Config, logger: Logger, db: DbClient) {
  const { embedding } = llmConfigFromEnv(config);
  const store = createPostgresKnowledgeStore({
    db: createDrizzleExecutor(db.db),
    dimensions: embedding.dimensions,
    vectorSearch: config.KB_VECTOR_BACKEND === "memory" ? "node" : "pgvector",
  });
  let warned = false;
  return (llm: LlmPort): KnowledgeService =>
    createKnowledgeService({
      store,
      embedder: {
        ...embedding,
        async embed(texts) {
          const result = await llm.embed({
            texts,
            purpose: "query",
            meta: { agent: "support", promptVersion: "knowledge-query-v1" },
          });
          if (!result.ok) throw new Error("query embedding unavailable");
          return result.value.vectors;
        },
      },
      onEmbeddingFailure: () => {
        if (warned) return;
        warned = true;
        logger.warn("query embedding unavailable, using lexical ranking");
      },
    });
}

/**
 * The chat-turn runner: the support agent over the company brain, the bound student's SIS data
 * and channel-bound model access. Without any LLM provider the explicit fallback is the canned
 * runner, so a keyless local stack still exercises intake, outbox and send end to end.
 */
function buildAgentRunner(input: {
  config: Config;
  logger: Logger;
  db: DbClient;
  llm: Llm | undefined;
}): AgentRunner {
  const { config, logger, db, llm } = input;
  if (!llm) {
    logger.warn(
      { agentRunner: "support-offline" },
      "no LLM provider configured: deterministic support routes only, other turns get the canned reply",
    );
  } else {
    logger.info({ agentRunner: "support", kbMinScore: config.KB_MIN_SCORE }, "support agent wired");
  }
  const students = createStudentDirectory({ sql: db.sql });
  return createSupportAgentRunner({
    identity: students,
    knowledge: buildKnowledge(config, logger.child({ component: "knowledge" }), db),
    llm: llm ?? createOfflineLlm(),
    // Retention is not wired into the worker yet. Until holdout assignment is persisted, every
    // student reads as holdout, so a retention record can never authorise a send (fail closed).
    students,
    minScore: config.KB_MIN_SCORE,
    logger: logger.child({ component: "agent" }),
  });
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
  const { llm: llmInput, embedding } = llmConfigFromEnv(config);
  const parsed = parseLlmConfig(llmInput);
  const budget = createPgBudgetStore({ db: db.db, policy: parsed.budgets });

  const providerConfigured =
    config.GOOGLE_GENERATIVE_AI_API_KEY !== undefined ||
    config.GROQ_API_KEY !== undefined ||
    config.OLLAMA_BASE_URL !== undefined;
  let llm: Llm | undefined;
  if (providerConfigured) {
    const available = (spec: string) =>
      providerKeyConfigured(config, parseModelSpec(spec).provider);
    if (!available(parsed.routes.primary))
      throw new Error("LLM_DEFAULT_MODEL requires its provider credentials");
    if (parsed.routes.fallback && !available(parsed.routes.fallback))
      delete llmInput.routes.fallback;
    const embedder = available(embedding.model)
      ? createEmbedder({ ...embedding, providers: parsed.providers, privacy: parsed.privacy })
      : undefined;
    const costs = createCostEntriesRepo({ db: db.db });
    const llmLogger = logger.child({ component: "llm" });
    const record = (entry: LlmCallRecord) => {
      // The served ID comes from an arbitrary provider response. Only persist a verified match.
      const spec = entry.modelMismatch
        ? entry.requestedModel
        : (entry.servedModel ?? entry.requestedModel);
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
      ...(embedder ? { embedder } : {}),
      budget,
      onCall: record,
      onModelMismatch: (entry) =>
        llmLogger.error(
          { requested: entry.requestedModel },
          "provider served a different model; route marked unqualified",
        ),
    });
  }

  const channels = buildChannels(config, apiEnv, db);
  if (config.TELEGRAM_STAFF_CHAT_ID && !channels.telegram) {
    logger.warn(
      "TELEGRAM_STAFF_CHAT_ID is set but Telegram is not configured; alerts are logged only",
    );
  }
  const worker: WorkerServices = {
    channels,
    agentRunner: buildAgentRunner({ config, logger, db, llm }),
    // Logged always; also delivered to the Telegram staff chat when one is configured.
    notifier: createLogNotifier(logger.child({ component: "staff-alerts" })),
    ...(config.TELEGRAM_STAFF_CHAT_ID && channels.telegram
      ? { staffChatId: config.TELEGRAM_STAFF_CHAT_ID }
      : {}),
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
