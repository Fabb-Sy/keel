import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  customType,
  date,
  index,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  real,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/** Runtime tables: intake, outbox, controls, ledger and the company brain (RND sections 3.10, 6). */
export const app = pgSchema("app");

const tsvector = customType<{ data: string }>({ dataType: () => "tsvector" });

const createdAt = () => timestamp({ withTimezone: true }).notNull().defaultNow();
const updatedAt = () =>
  timestamp({ withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date());

const inList = (column: string, values: readonly string[]) =>
  sql.raw(`${column} in (${values.map((value) => `'${value}'`).join(", ")})`);

export const CHANNELS = ["web", "telegram", "whatsapp"] as const;
export const DISPATCH_STATES = [
  "dispatched",
  "skipped_suppressed",
  "skipped_human",
  "held_for_drain",
] as const;
export const OUTBOX_STATES = [
  "pending",
  "sending",
  "sent",
  "failed",
  "cancelled",
  "unknown",
] as const;
export const DELIVERY_STATUSES = ["sent", "delivered", "read", "failed"] as const;
export const CONVERSATION_MODES = ["agent", "human"] as const;
export const PENDING_ACTION_STATES = [
  "open",
  "approved",
  "rejected",
  "expired",
  "completed",
  "cancelled",
] as const;
export const KB_AUDIENCES = ["public", "staff"] as const;
export const INGEST_JOB_STATES = [
  "queued",
  "running",
  "paused",
  "completed",
  "failed",
  "cancelled",
] as const;
/** Fixed by the optional pgvector expression index `(embedding::vector(768))`. */
export const KB_EMBEDDING_DIMENSIONS = 768;

/** Inbound events, deduplicated on `(channel, account_id, event_key)`; see RND 6.1. */
export const inboxEvents = app.table(
  "inbox_events",
  {
    id: uuid().primaryKey().defaultRandom(),
    channel: text().notNull(),
    accountId: text().notNull(),
    /** `<chat_id>:<message_id>`; the chat workflow id is `<channel>:<event_key>`. */
    eventKey: text().notNull(),
    chatId: text().notNull(),
    conversationId: text().notNull(),
    providerMessageId: text().notNull(),
    senderId: text().notNull(),
    body: text(),
    payload: jsonb().$type<Record<string, unknown>>(),
    dispatchState: text().notNull(),
    receivedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    dispatchedAt: timestamp({ withTimezone: true }),
  },
  (t) => [
    unique("inbox_events_channel_account_event_key").on(t.channel, t.accountId, t.eventKey),
    index("inbox_events_held_for_drain_idx")
      .on(t.conversationId, t.receivedAt, t.id)
      .where(sql`${t.dispatchState} = 'held_for_drain'`),
    index("inbox_events_conversation_idx").on(t.conversationId, t.receivedAt),
    check("inbox_events_channel_check", inList("channel", CHANNELS)),
    check("inbox_events_dispatch_state_check", inList("dispatch_state", DISPATCH_STATES)),
  ],
);

/** Provider delivery receipts. They never start chat work; delivery state only moves forward. */
export const statusEvents = app.table(
  "status_events",
  {
    id: uuid().primaryKey().defaultRandom(),
    channel: text().notNull(),
    providerMessageId: text().notNull(),
    status: text().notNull(),
    occurredAt: timestamp({ withTimezone: true }).notNull(),
    outboxKey: text(),
    payload: jsonb().$type<Record<string, unknown>>(),
    receivedAt: createdAt(),
  },
  (t) => [
    unique("status_events_dedup").on(t.channel, t.providerMessageId, t.status, t.occurredAt),
    index("status_events_outbox_key_idx").on(t.outboxKey),
    check("status_events_channel_check", inList("channel", CHANNELS)),
    check("status_events_status_check", inList("status", DELIVERY_STATUSES)),
  ],
);

/** Outbox claim protocol (RND 6.2). `unknown` is never resent automatically. */
export const outboxMessages = app.table(
  "outbox_messages",
  {
    id: uuid().primaryKey().defaultRandom(),
    /** Business key, for example `reply:<inbox_event_id>` or `retention:<student_id>:<period>`. */
    key: text().notNull().unique("outbox_messages_key"),
    channel: text().notNull(),
    accountId: text().notNull(),
    chatId: text().notNull(),
    conversationId: text(),
    body: text().notNull(),
    purpose: text().notNull(),
    state: text().notNull().default("pending"),
    attemptId: uuid(),
    claimedAt: timestamp({ withTimezone: true }),
    providerMessageId: text(),
    deliveryStatus: text(),
    reason: text(),
    sentAt: timestamp({ withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("outbox_messages_state_claimed_idx").on(t.state, t.claimedAt),
    index("outbox_messages_provider_message_idx").on(t.channel, t.providerMessageId),
    check("outbox_messages_channel_check", inList("channel", CHANNELS)),
    check("outbox_messages_state_check", inList("state", OUTBOX_STATES)),
  ],
);

/** Opt-outs. Checked at intake and again immediately before every send. */
export const suppressions = app.table(
  "suppressions",
  {
    id: uuid().primaryKey().defaultRandom(),
    channel: text().notNull(),
    chatId: text().notNull(),
    reason: text().notNull(),
    source: text().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("suppressions_channel_chat").on(t.channel, t.chatId),
    check("suppressions_channel_check", inList("channel", CHANNELS)),
  ],
);

/** Human takeover per conversation. */
export const conversationControls = app.table(
  "conversation_controls",
  {
    conversationId: text().primaryKey(),
    channel: text().notNull(),
    chatId: text().notNull(),
    mode: text().notNull().default("agent"),
    setBy: text(),
    reason: text(),
    updatedAt: updatedAt(),
  },
  () => [
    check("conversation_controls_mode_check", inList("mode", CONVERSATION_MODES)),
    check("conversation_controls_channel_check", inList("channel", CHANNELS)),
  ],
);

/** Long waits stored as data (RND 6.4). Transitions start `pending:<id>:<transition>` workflows. */
export const pendingActions = app.table(
  "pending_actions",
  {
    id: uuid().primaryKey().defaultRandom(),
    businessKey: text().notNull().unique("pending_actions_business_key"),
    kind: text().notNull(),
    state: text().notNull().default("open"),
    subjectRef: text(),
    payload: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    deadlineAt: timestamp({ withTimezone: true }).notNull(),
    resolvedAt: timestamp({ withTimezone: true }),
    resolvedBy: text(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("pending_actions_open_deadline_idx").on(t.deadlineAt).where(sql`${t.state} = 'open'`),
    check("pending_actions_state_check", inList("state", PENDING_ACTION_STATES)),
  ],
);

/** Cost and usage ledger: one row per LLM or embedding call. */
export const costEntries = app.table(
  "cost_entries",
  {
    id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    occurredAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    agent: text().notNull(),
    promptVersion: text(),
    budgetSlice: text(),
    provider: text().notNull(),
    model: text().notNull(),
    purpose: text().notNull(),
    inputTokens: integer().notNull().default(0),
    outputTokens: integer().notNull().default(0),
    costMicros: bigint({ mode: "number" }).notNull().default(0),
    latencyMs: integer(),
    outcome: text().notNull(),
    workflowId: text(),
    traceId: text(),
  },
  (t) => [
    index("cost_entries_occurred_idx").on(t.occurredAt),
    index("cost_entries_agent_occurred_idx").on(t.agent, t.occurredAt),
  ],
);

/** Company brain documents (Markdown in Git with front matter). */
export const kbDocuments = app.table(
  "kb_documents",
  {
    id: uuid().primaryKey().defaultRandom(),
    /** Front matter `id`, stable across renames; exposed as `documentId` by the knowledge port. */
    docKey: text().notNull().unique("kb_documents_doc_key"),
    path: text().notNull().unique("kb_documents_path"),
    title: text().notNull(),
    owner: text(),
    audience: text().notNull().default("public"),
    status: text().notNull().default("published"),
    lang: text(),
    effectiveDate: date({ mode: "string" }),
    reviewDate: date({ mode: "string" }),
    expiryDate: date({ mode: "string" }),
    contentHash: text().notNull(),
    /** Bumped on every publish. */
    revision: integer().notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  () => [check("kb_documents_audience_check", inList("audience", KB_AUDIENCES))],
);

/**
 * Chunks with FTS and embeddings. `embedding` is canonical `real[]` (768 L2-normalised values) on
 * both vector backends, so dumps restore across them. The pgvector HNSW expression index is an
 * optional migration applied only when `CREATE EXTENSION vector` succeeds.
 */
export const kbChunks = app.table(
  "kb_chunks",
  {
    id: uuid().primaryKey().defaultRandom(),
    documentId: uuid()
      .notNull()
      .references(() => kbDocuments.id, { onDelete: "cascade" }),
    ordinal: integer().notNull(),
    section: text().notNull(),
    content: text().notNull(),
    tokenCount: integer(),
    /** Lets ingestion re-embed only changed chunks. */
    contentHash: text(),
    embedding: real().array(),
    embeddingModel: text(),
    contentTsv: tsvector().generatedAlwaysAs(sql`to_tsvector('simple', content)`),
    createdAt: createdAt(),
  },
  (t) => [
    unique("kb_chunks_document_ordinal").on(t.documentId, t.ordinal),
    index("kb_chunks_content_tsv_idx").using("gin", t.contentTsv),
    check(
      "kb_chunks_embedding_dimensions_check",
      sql.raw(
        `embedding is null or (array_length(embedding, 1) = ${KB_EMBEDDING_DIMENSIONS} and embedding_model is not null)`,
      ),
    ),
  ],
);

/** Durable runtime flags such as `drain` (RND 6.5) and the Telegram ingress mode. */
export const runtimeFlags = app.table("runtime_flags", {
  name: text().primaryKey(),
  value: jsonb().$type<unknown>().notNull(),
  release: text(),
  setAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

/** Monthly or daily counters for free-tier quotas (ngrok requests, Langfuse units, LLM slices). */
export const usageCounters = app.table(
  "usage_counters",
  {
    counter: text().notNull(),
    period: text().notNull(),
    value: bigint({ mode: "number" }).notNull().default(0),
    updatedAt: updatedAt(),
  },
  (t) => [primaryKey({ name: "usage_counters_pk", columns: [t.counter, t.period] })],
);

/** Resumable ingest jobs, so a drain can cancel ingest instead of waiting for it. */
export const ingestJobs = app.table(
  "ingest_jobs",
  {
    id: uuid().primaryKey().defaultRandom(),
    source: text().notNull(),
    state: text().notNull().default("queued"),
    cursor: jsonb().$type<Record<string, unknown>>(),
    error: text(),
    startedAt: timestamp({ withTimezone: true }),
    finishedAt: timestamp({ withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("ingest_jobs_one_active_per_source")
      .on(t.source)
      .where(sql`${t.state} in ('queued', 'running', 'paused')`),
    check("ingest_jobs_state_check", inList("state", INGEST_JOB_STATES)),
  ],
);
