import { type Clock, systemClock } from "@keel/core";

export interface TokenBucketOptions {
  /** Maximum burst tokens in each per-key bucket (e.g. 6 messages per minute). */
  capacity: number;
  /** Number of tokens refilled per `refillIntervalMs`. */
  refillTokens: number;
  /** Refill period in milliseconds (e.g. 60_000 for per-minute). */
  refillIntervalMs: number;
  /** Optional total lifetime consumption cap per key (e.g. 20 turns per session). */
  maxTotal?: number;
  /** Idle duration in ms after which untouched buckets are evicted by `prune()`. Defaults to 2 h. */
  idleEvictMs?: number;
  /**
   * Maximum number of tracked keys (defaults to 10_000). When full, idle buckets are pruned; if it
   * is still full, new keys are refused (fail closed) so a flood cannot grow memory without bound.
   */
  maxKeys?: number;
  clock?: Clock;
}

export type RateLimitDecision =
  | {
      readonly allowed: true;
      readonly remaining: number;
      readonly totalUsed: number;
      readonly retryAfterMs: 0;
    }
  | {
      readonly allowed: false;
      readonly reason: "rate_limited" | "session_limit_reached" | "too_many_keys";
      readonly remaining: number;
      readonly totalUsed: number;
      readonly retryAfterMs: number;
    };

export interface TokenBucketRateLimiter {
  consume(key: string, cost?: number): RateLimitDecision;
  reset(key: string): void;
  prune(): number;
  readonly size: number;
}

interface BucketState {
  tokens: number;
  lastRefillMs: number;
  lastSeenMs: number;
  totalUsed: number;
}

const DEFAULT_IDLE_EVICT_MS = 2 * 60 * 60 * 1000;
const DEFAULT_MAX_KEYS = 10_000;

/**
 * Per-session in-memory token bucket rate limiter to protect the shared LLM quota from public
 * web chat bursts (RND section 6.8).
 */
export function createTokenBucketRateLimiter(options: TokenBucketOptions): TokenBucketRateLimiter {
  if (!Number.isFinite(options.capacity) || options.capacity <= 0) {
    throw new Error("Token bucket capacity must be a positive number");
  }
  if (!Number.isFinite(options.refillTokens) || options.refillTokens <= 0) {
    throw new Error("Token bucket refillTokens must be a positive number");
  }
  if (!Number.isFinite(options.refillIntervalMs) || options.refillIntervalMs <= 0) {
    throw new Error("Token bucket refillIntervalMs must be a positive number");
  }
  if (
    options.maxTotal !== undefined &&
    (!Number.isFinite(options.maxTotal) || options.maxTotal <= 0)
  ) {
    throw new Error("Token bucket maxTotal must be a positive number");
  }

  const clock = options.clock ?? systemClock;
  const idleEvictMs = options.idleEvictMs ?? DEFAULT_IDLE_EVICT_MS;
  const maxKeys = options.maxKeys ?? DEFAULT_MAX_KEYS;
  const refillRatePerMs = options.refillTokens / options.refillIntervalMs;
  const buckets = new Map<string, BucketState>();

  function prune(): number {
    const nowMs = clock.now().getTime();
    let removed = 0;
    for (const [key, bucket] of buckets) {
      if (nowMs - bucket.lastSeenMs >= idleEvictMs) {
        buckets.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  return {
    consume(key: string, cost = 1): RateLimitDecision {
      if (!Number.isFinite(cost) || cost <= 0) {
        throw new Error("Token bucket cost must be a positive number");
      }

      const nowMs = clock.now().getTime();
      let bucket = buckets.get(key);
      if (!bucket) {
        if (buckets.size >= maxKeys && (prune() === 0 || buckets.size >= maxKeys)) {
          return {
            allowed: false,
            reason: "too_many_keys",
            remaining: 0,
            totalUsed: 0,
            retryAfterMs: options.refillIntervalMs,
          };
        }
        bucket = {
          tokens: options.capacity,
          lastRefillMs: nowMs,
          lastSeenMs: nowMs,
          totalUsed: 0,
        };
        buckets.set(key, bucket);
      } else {
        const elapsedMs = Math.max(0, nowMs - bucket.lastRefillMs);
        if (elapsedMs > 0) {
          bucket.tokens = Math.min(options.capacity, bucket.tokens + elapsedMs * refillRatePerMs);
          bucket.lastRefillMs = nowMs;
        }
        bucket.lastSeenMs = nowMs;
      }

      if (options.maxTotal !== undefined && bucket.totalUsed + cost > options.maxTotal) {
        return {
          allowed: false,
          reason: "session_limit_reached",
          remaining: Math.floor(bucket.tokens),
          totalUsed: bucket.totalUsed,
          retryAfterMs: 0,
        };
      }

      if (bucket.tokens < cost) {
        const deficit = cost - bucket.tokens;
        const retryAfterMs = Math.ceil(deficit / refillRatePerMs);
        return {
          allowed: false,
          reason: "rate_limited",
          remaining: Math.floor(bucket.tokens),
          totalUsed: bucket.totalUsed,
          retryAfterMs,
        };
      }

      bucket.tokens -= cost;
      bucket.totalUsed += cost;
      return {
        allowed: true,
        remaining: Math.floor(bucket.tokens),
        totalUsed: bucket.totalUsed,
        retryAfterMs: 0,
      };
    },

    reset(key: string): void {
      buckets.delete(key);
    },

    prune,

    get size(): number {
      return buckets.size;
    },
  };
}

export interface WebChatLimitsOptions {
  /** Messages per minute per session (RND 6.8 default 6, `WEBCHAT_MESSAGES_PER_MINUTE`). */
  messagesPerMinute?: number;
  /** Turns per session (RND 6.8 default 20, `WEBCHAT_TURNS_PER_SESSION`). */
  turnsPerSession?: number;
  /** Sessions active at the same time across all clients (RND 6.8 default 20). */
  maxActiveSessions?: number;
  clock?: Clock;
}

export type SessionAdmission =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly reason: "too_many_sessions";
      readonly retryAfterMs: number;
    };

export interface WebChatLimits {
  /** Call when issuing a session token; refuses once `maxActiveSessions` unexpired sessions exist. */
  admitSession(sessionId: string, expiresAt: Date): SessionAdmission;
  /** Call for every chat message before any model work; enforces per-minute and per-session caps. */
  consumeMessage(sessionId: string): RateLimitDecision;
  readonly activeSessions: number;
}

/**
 * The in-memory web chat limits from RND 6.8 that protect the shared LLM quota: messages per
 * minute per session, turns per session and a global cap on active sessions. The per-IP daily
 * session counter must survive restarts, so it lives in `app.rate_counters` (runtime), not here.
 */
export function createWebChatLimits(options: WebChatLimitsOptions = {}): WebChatLimits {
  const clock = options.clock ?? systemClock;
  const messagesPerMinute = options.messagesPerMinute ?? 6;
  const maxActiveSessions = options.maxActiveSessions ?? 20;
  if (!Number.isInteger(maxActiveSessions) || maxActiveSessions <= 0) {
    throw new Error("maxActiveSessions must be a positive integer");
  }
  const messages = createTokenBucketRateLimiter({
    capacity: messagesPerMinute,
    refillTokens: messagesPerMinute,
    refillIntervalMs: 60_000,
    maxTotal: options.turnsPerSession ?? 20,
    clock,
  });
  const active = new Map<string, number>();

  function dropExpired(nowMs: number): void {
    for (const [sessionId, expiresAtMs] of active) {
      if (expiresAtMs <= nowMs) {
        active.delete(sessionId);
        messages.reset(sessionId);
      }
    }
  }

  return {
    admitSession(sessionId: string, expiresAt: Date): SessionAdmission {
      const nowMs = clock.now().getTime();
      dropExpired(nowMs);
      if (!active.has(sessionId) && active.size >= maxActiveSessions) {
        const soonest = Math.min(...active.values());
        return {
          allowed: false,
          reason: "too_many_sessions",
          retryAfterMs: Math.max(1_000, soonest - nowMs),
        };
      }
      active.set(sessionId, expiresAt.getTime());
      return { allowed: true };
    },

    consumeMessage(sessionId: string): RateLimitDecision {
      return messages.consume(sessionId);
    },

    get activeSessions(): number {
      dropExpired(clock.now().getTime());
      return active.size;
    },
  };
}
