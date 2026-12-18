import { Agent, fetch as directFetch } from "undici";
import { z } from "zod";
import { createRng, seedUuid } from "../seed/prng.js";
import {
  DEFAULT_TRAFFIC_MIX,
  TRAFFIC_CATEGORIES,
  TRAFFIC_CORPUS,
  type TrafficCategory,
  type TrafficConversation,
} from "./corpus.js";

export interface TrafficPlanOptions {
  seed?: string | number;
  /** Total messages to send. */
  messages: number;
  /** Average inbound messages per minute across all conversations. */
  ratePerMinute: number;
  /** Conversations open at the same time; their turns interleave. */
  concurrency?: number;
  mix?: Partial<Record<TrafficCategory, number>>;
  /** Random spread around each slot, as a fraction of the interval (0 = exact, max 0.45). */
  jitter?: number;
  corpus?: readonly TrafficConversation[];
}

export interface PlannedMessage {
  /** Milliseconds after the start of the run. */
  atMs: number;
  /** Index of the simulated visitor; each gets its own web chat session. */
  visitor: number;
  conversationId: string;
  category: TrafficCategory;
  turn: number;
  text: string;
  /** Client-generated UUID, as the web chat widget sends. */
  messageId: string;
}

/** Deterministic schedule: the same options always produce the same messages and timings. */
export function planTraffic(options: TrafficPlanOptions): PlannedMessage[] {
  z.number().int().min(0).max(100_000).parse(options.messages);
  z.number().positive().max(600).parse(options.ratePerMinute);
  z.number()
    .int()
    .min(1)
    .max(100)
    .parse(options.concurrency ?? 4);
  z.number()
    .finite()
    .parse(options.jitter ?? 0);
  if ((options.messages * 60_000) / options.ratePerMinute > 2_147_483_647)
    throw new Error("schedule exceeds timer range");
  const seed = options.seed ?? "traffic";
  const rng = createRng(`${seed}:traffic`);
  const corpus = options.corpus ?? TRAFFIC_CORPUS;
  const mix = { ...DEFAULT_TRAFFIC_MIX, ...options.mix };
  const byCategory = new Map<TrafficCategory, TrafficConversation[]>();
  for (const conversation of corpus) {
    byCategory.set(conversation.category, [
      ...(byCategory.get(conversation.category) ?? []),
      conversation,
    ]);
  }
  const weights = Object.fromEntries(
    TRAFFIC_CATEGORIES.filter((category) => (byCategory.get(category)?.length ?? 0) > 0).map(
      (category) => [category, mix[category] ?? 0],
    ),
  ) as Record<TrafficCategory, number>;
  if (Object.values(weights).every((weight) => weight <= 0))
    throw new Error("traffic mix selects no conversations");

  const interval = 60_000 / options.ratePerMinute;
  // Below 0.5 so jitter never swaps two turns of the same visitor.
  const jitter = Math.min(Math.max(options.jitter ?? 0.2, 0), 0.45);
  const concurrency = Math.max(1, options.concurrency ?? 4);
  let nextVisitor = 0;
  const open = (): { visitor: number; conversation: TrafficConversation; turn: number } => {
    const category = rng.weighted(weights);
    const conversation = rng.pick(byCategory.get(category) ?? []);
    return { visitor: nextVisitor++, conversation, turn: 0 };
  };
  const active = Array.from({ length: concurrency }, open);

  const plan: PlannedMessage[] = [];
  for (let i = 0; i < options.messages; i++) {
    const slot = i % active.length;
    const state = active[slot] as (typeof active)[number];
    const offset = (rng.next() * 2 - 1) * jitter * interval;
    plan.push({
      atMs: Math.max(0, Math.round(i * interval + offset)),
      visitor: state.visitor,
      conversationId: state.conversation.id,
      category: state.conversation.category,
      turn: state.turn,
      text: state.conversation.turns[state.turn] as string,
      messageId: seedUuid(`traffic:${seed}:${state.visitor}:${state.turn}`),
    });
    state.turn += 1;
    if (state.turn >= state.conversation.turns.length) active[slot] = open();
  }
  // Jitter may reorder adjacent slots; keep each visitor's turns in order by time.
  return plan.sort((a, b) => a.atMs - b.atMs || a.visitor - b.visitor || a.turn - b.turn);
}

export interface TrafficRunOptions {
  plan: readonly PlannedMessage[];
  /** HTTP(S) loopback origin only. */
  baseUrl: string;
  /** Defaults to true. Only explicit false enables replay. */
  dryRun?: boolean;
  /** Waits after creating a session; the web chat rejects messages sent too soon (default 2 s). */
  sessionWarmupMs?: number;
  sessionPath?: string;
  messagesPath?: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (line: string) => void;
}

export interface TrafficReport {
  planned: number;
  sent: number;
  sessions: number;
  /** HTTP status code (or `error`) to count. */
  statuses: Record<string, number>;
  latencyMs: { p50: number; p95: number; max: number };
  byCategory: Record<string, number>;
  durationMs: number;
}

export class TrafficTargetError extends Error {
  override name = "TrafficTargetError";
}

export function assertLoopback(baseUrl: string): URL {
  // Check the literal authority before URL normalisation. Pin localhost to avoid DNS.
  if (
    !/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?\/?$/i.test(baseUrl) ||
    !URL.canParse(baseUrl)
  ) {
    throw new TrafficTargetError("expected a loopback HTTP(S) origin");
  }
  const url = new URL(baseUrl);
  if (url.hostname === "localhost") url.hostname = "127.0.0.1";
  return url;
}

function endpoint(base: URL, path: string): URL {
  if (!/^\/[a-z0-9/_-]+$/i.test(path) || path.startsWith("//")) {
    throw new TrafficTargetError("expected a local endpoint path");
  }
  return new URL(path, base);
}

/**
 * Replays a plan against the web chat endpoints: `POST /webchat/session` once per visitor, then
 * `POST /webchat/messages` with the session token for each turn at its scheduled time.
 * Rate-limit responses (429) are counted, not retried: they are a result of a quota test.
 */
export async function runTraffic(options: TrafficRunOptions): Promise<TrafficReport> {
  const now = options.now ?? (() => performance.now());
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const log = options.log ?? (() => {});
  const byCategory: Record<string, number> = {};
  for (const message of options.plan)
    byCategory[message.category] = (byCategory[message.category] ?? 0) + 1;
  const started = now();

  const base = assertLoopback(options.baseUrl);
  const sessionUrl = endpoint(base, options.sessionPath ?? "/webchat/session");
  const messagesUrl = endpoint(base, options.messagesPath ?? "/webchat/messages");
  if (options.dryRun !== false) {
    for (const message of options.plan) {
      log(
        `+${(message.atMs / 1000).toFixed(1).padStart(7)}s visitor=${message.visitor} ${message.category}#${message.turn}`,
      );
    }
    return {
      planned: options.plan.length,
      sent: 0,
      sessions: new Set(options.plan.map((message) => message.visitor)).size,
      statuses: {},
      latencyMs: { p50: 0, p95: 0, max: 0 },
      byCategory,
      durationMs: 0,
    };
  }

  // Avoid a process-wide proxy dispatcher and refuse redirects at both hops.
  const dispatcher = new Agent({ connections: 8 });
  const post = (url: URL, headers?: Record<string, string>, body?: string) => {
    const init = {
      method: "POST",
      redirect: "error" as const,
      signal: AbortSignal.timeout(15_000),
      headers,
      body,
    };
    return options.fetch ? options.fetch(url, init) : directFetch(url, { ...init, dispatcher });
  };
  // Limit actual request starts even when warmups finish together or visitors fall behind.
  const pace = () => {
    let next = started;
    let queue = Promise.resolve();
    return () => {
      queue = queue.then(async () => {
        await sleep(Math.max(0, next - now()));
        next = now() + 100;
      });
      return queue;
    };
  };
  const sessionSlot = pace();
  const messageSlot = pace();
  const warmup = options.sessionWarmupMs ?? 2_100;
  const statuses: Record<string, number> = {};
  const latencies: number[] = [];
  const count = (key: string) => {
    statuses[key] = (statuses[key] ?? 0) + 1;
  };

  const sessions = new Map<number, Promise<string | undefined>>();
  const openSession = (visitor: number): Promise<string | undefined> => {
    let pending = sessions.get(visitor);
    if (!pending) {
      pending = (async () => {
        try {
          await sessionSlot();
          const response = await post(sessionUrl);
          if (!response.ok) {
            await response.body?.cancel();
            count(`session_${response.status}`);
            return undefined;
          }
          const body = z.object({ token: z.string().min(1) }).safeParse(await response.json());
          if (!body.success) {
            count("session_bad_body");
            return undefined;
          }
          await sleep(warmup);
          return body.data.token;
        } catch {
          count("session_error");
          return undefined;
        }
      })();
      sessions.set(visitor, pending);
    }
    return pending;
  };

  // Each visitor sends its turns in order; visitors run concurrently.
  const visitors = new Map<number, PlannedMessage[]>();
  for (const message of options.plan)
    visitors.set(message.visitor, [...(visitors.get(message.visitor) ?? []), message]);
  let sent = 0;
  try {
    await Promise.all(
      [...visitors.entries()].map(async ([visitor, messages]) => {
        const first = messages[0];
        if (!first) return;
        // Open the session early enough that the warm-up ends at the first scheduled turn.
        const openAt = Math.max(0, first.atMs - warmup);
        await sleep(Math.max(0, openAt - (now() - started)));
        const token = await openSession(visitor);
        if (!token) return;
        for (const message of messages) {
          await sleep(Math.max(0, message.atMs - (now() - started)));
          await messageSlot();
          const sendStart = now();
          try {
            const response = await post(
              messagesUrl,
              { "content-type": "application/json", authorization: `Bearer ${token}` },
              JSON.stringify({ messageId: message.messageId, text: message.text }),
            );
            await response.body?.cancel();
            count(String(response.status));
          } catch {
            count("error");
          }
          latencies.push(now() - sendStart);
          sent += 1;
        }
      }),
    );
  } finally {
    await dispatcher.close();
  }
  latencies.sort((a, b) => a - b);
  const pct = (p: number) =>
    Math.round(latencies[Math.min(latencies.length - 1, Math.floor(p * latencies.length))] ?? 0);
  return {
    planned: options.plan.length,
    sent,
    sessions: sessions.size,
    statuses,
    latencyMs: { p50: pct(0.5), p95: pct(0.95), max: Math.round(latencies.at(-1) ?? 0) },
    byCategory,
    durationMs: Math.round(now() - started),
  };
}
