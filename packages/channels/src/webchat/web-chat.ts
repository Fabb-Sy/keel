import { randomUUID } from "node:crypto";
import {
  type ChannelCapabilities,
  type ChannelPort,
  type ChannelSendError,
  type ChannelVerifyError,
  type Clock,
  err,
  eventKey,
  type InboundEvent,
  type InboundMessage,
  type OutboundText,
  type OutboxKey,
  ok,
  ProviderMessageId,
  type RawInbound,
  type Result,
  systemClock,
} from "@keel/core";
import { z } from "zod";
import { getHeader, parseUtf8Json } from "../http.js";
import {
  type IssueSessionTokenOptions,
  issueWebChatSessionToken,
  type VerifySessionTokenOptions,
  verifyWebChatSessionToken,
  type WebChatSession,
  type WebChatTokenClaims,
  type WebChatTokenError,
} from "./token.js";

const DEFAULT_ACCOUNT_ID = "web";
const DEFAULT_MAX_TEXT_LENGTH = 1_000;
const DEFAULT_MAX_QUEUE_SIZE = 100;
const DEFAULT_HISTORY_LIMIT = 50;
const DEFAULT_MAX_HISTORY_SESSIONS = 1_000;
/** RND 6.8: a message less than 2 s after the session was issued is rejected. */
const DEFAULT_MIN_SESSION_AGE_MS = 2_000;
const MIN_SESSION_SECRET_LENGTH = 32;

export interface WebChatOutboundEvent {
  readonly id: ProviderMessageId;
  readonly sessionId: string;
  readonly text: string;
  readonly outboxKey: OutboxKey;
  readonly sentAt: Date;
}

export interface WebChatChannelDeps {
  /** HMAC key for session tokens and the client IP hash (at least 32 characters). */
  sessionSecret: string;
  clock?: Clock;
  /** Session token lifetime in ms (defaults to 2 hours). */
  sessionTtlMs?: number;
  /** Maximum inbound message length in characters (defaults to 1_000). */
  maxTextLength?: number;
  /** Minimum ms elapsed after session issuance before accepting messages (bot filter; defaults to 2_000). */
  minSessionAgeMs?: number;
  /**
   * Public origin of the web chat (for example `https://demo.example.org`). When set, requests
   * whose `Origin` header is missing or different are rejected (RND 6.8).
   */
  allowedOrigin?: string;
  /**
   * Resolves the client address from the trusted ingress header. When set, a token issued with a
   * client IP hash is accepted only from the same address.
   */
  resolveClientIp?: (raw: RawInbound) => string | undefined;
  /** Account ID attached to parsed inbound events (defaults to "web"). */
  accountId?: string;
  /** Custom session ID generator (defaults to `crypto.randomUUID`). */
  generateSessionId?: () => string;
  /** Custom outbound message ID generator (defaults to `crypto.randomUUID`). */
  generateMessageId?: () => string;
  /** Maximum queued events per SSE subscriber before oldest drops (defaults to 100). */
  maxQueueSize?: number;
  /** Maximum outbound events retained in memory per session for reconciliation (defaults to 50). */
  historyLimit?: number;
  /** Maximum sessions with retained history; the least recently used is dropped (defaults to 1_000). */
  maxHistorySessions?: number;
}

export interface WebChatChannel extends ChannelPort {
  readonly kind: "web";
  issueSessionToken(options?: IssueSessionTokenOptions): WebChatSession;
  verifySessionToken(
    token: string,
    options?: VerifySessionTokenOptions,
  ): Result<WebChatTokenClaims, WebChatTokenError>;
  /** Subscribes to outbound events for a session as an async iterator (ideal for SSE routes). */
  subscribe(
    sessionId: string,
    options?: { signal?: AbortSignal },
  ): AsyncIterableIterator<WebChatOutboundEvent>;
  /** Returns recent outbound messages sent to a session (useful for outbox reconciliation). */
  getHistory(sessionId: string): readonly WebChatOutboundEvent[];
}

interface SubscriberQueue {
  buffer: WebChatOutboundEvent[];
  waiters: Array<(result: IteratorResult<WebChatOutboundEvent>) => void>;
  closed: boolean;
}

function extractToken(headers: Readonly<Record<string, string | undefined>>): string | undefined {
  const auth = getHeader(headers, "authorization");
  if (auth) {
    const match = /^Bearer\s+(\S+)$/i.exec(auth.trim());
    if (match?.[1]) {
      return match[1];
    }
  }
  const direct = getHeader(headers, "x-webchat-token")?.trim();
  return direct && direct.length > 0 ? direct : undefined;
}

/** Formats a `WebChatOutboundEvent` as a Server-Sent Events (SSE) frame. */
export function formatWebChatSseEvent(event: WebChatOutboundEvent): string {
  const data = JSON.stringify({
    id: event.id,
    sessionId: event.sessionId,
    text: event.text,
    outboxKey: event.outboxKey,
    sentAt: event.sentAt.toISOString(),
  });
  return `id: ${event.id}\nevent: message\ndata: ${data}\n\n`;
}

const WEB_CHAT_CAPABILITIES: ChannelCapabilities = {
  correlationKey: true,
  deliveryReceipts: false,
  serviceWindow: false,
  templates: false,
};

export function createWebChatChannel(deps: WebChatChannelDeps): WebChatChannel {
  if (deps.sessionSecret.length < MIN_SESSION_SECRET_LENGTH) {
    throw new Error(
      `Web chat sessionSecret must be at least ${MIN_SESSION_SECRET_LENGTH} characters`,
    );
  }
  const clock = deps.clock ?? systemClock;
  const accountId = deps.accountId ?? DEFAULT_ACCOUNT_ID;
  const maxTextLength = deps.maxTextLength ?? DEFAULT_MAX_TEXT_LENGTH;
  const minSessionAgeMs = deps.minSessionAgeMs ?? DEFAULT_MIN_SESSION_AGE_MS;
  const maxHistorySessions = deps.maxHistorySessions ?? DEFAULT_MAX_HISTORY_SESSIONS;
  const allowedOrigin = deps.allowedOrigin?.replace(/\/+$/, "");
  const maxQueueSize = deps.maxQueueSize ?? DEFAULT_MAX_QUEUE_SIZE;
  const historyLimit = deps.historyLimit ?? DEFAULT_HISTORY_LIMIT;
  const generateMessageId = deps.generateMessageId ?? randomUUID;

  const inboundBodySchema = z.object({
    messageId: z.uuid(),
    text: z.string().trim().min(1, "text must not be empty").max(maxTextLength),
    website: z.string().optional(),
  });

  const subscribers = new Map<string, Set<SubscriberQueue>>();
  const history = new Map<string, WebChatOutboundEvent[]>();

  function pushToSubscriber(queue: SubscriberQueue, event: WebChatOutboundEvent): void {
    if (queue.closed) {
      return;
    }
    const waiter = queue.waiters.shift();
    if (waiter) {
      waiter({ value: event, done: false });
      return;
    }
    if (queue.buffer.length >= maxQueueSize) {
      queue.buffer.shift();
    }
    queue.buffer.push(event);
  }

  return {
    kind: "web",
    capabilities: WEB_CHAT_CAPABILITIES,

    issueSessionToken(options?: IssueSessionTokenOptions): WebChatSession {
      return issueWebChatSessionToken(
        {
          sessionSecret: deps.sessionSecret,
          clock,
          generateSessionId: deps.generateSessionId,
          defaultTtlMs: deps.sessionTtlMs,
        },
        options,
      );
    },

    verifySessionToken(
      token: string,
      options?: VerifySessionTokenOptions,
    ): Result<WebChatTokenClaims, WebChatTokenError> {
      return verifyWebChatSessionToken(
        token,
        { sessionSecret: deps.sessionSecret, clock },
        options,
      );
    },

    async verifyAndParse(raw: RawInbound): Promise<Result<InboundEvent[], ChannelVerifyError>> {
      if (allowedOrigin !== undefined && getHeader(raw.headers, "origin") !== allowedOrigin) {
        return err({ kind: "bad_signature" });
      }

      const token = extractToken(raw.headers);
      if (!token) {
        return err({ kind: "bad_signature" });
      }

      const clientIp = deps.resolveClientIp?.(raw);
      const verified = verifyWebChatSessionToken(
        token,
        { sessionSecret: deps.sessionSecret, clock },
        clientIp === undefined ? undefined : { clientIp },
      );
      if (!verified.ok) {
        return err({ kind: "bad_signature" });
      }

      const claims = verified.value;
      if (
        minSessionAgeMs > 0 &&
        clock.now().getTime() - claims.issuedAt.getTime() < minSessionAgeMs
      ) {
        return err({
          kind: "malformed",
          detail: "Message sent too quickly after session creation",
        });
      }

      const decoded = parseUtf8Json(raw.body);
      if (!decoded.ok) {
        return err({ kind: "malformed", detail: decoded.detail });
      }

      const parsed = inboundBodySchema.safeParse(decoded.value);
      if (!parsed.success) {
        return err({
          kind: "malformed",
          detail: parsed.error.issues
            .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
            .join("; "),
        });
      }

      if (parsed.data.website && parsed.data.website.trim().length > 0) {
        return err({ kind: "malformed", detail: "Honeypot field must be empty" });
      }

      const inbound: InboundMessage = {
        type: "message",
        channel: "web",
        accountId,
        chatId: claims.sessionId,
        eventKey: eventKey({
          chatId: claims.sessionId,
          messageId: parsed.data.messageId,
        }),
        providerMessageId: ProviderMessageId(parsed.data.messageId),
        senderId: claims.sessionId,
        text: parsed.data.text,
        receivedAt: clock.now(),
      };

      return ok([inbound]);
    },

    async send(
      message: OutboundText,
    ): Promise<Result<{ providerMessageId: ProviderMessageId }, ChannelSendError>> {
      const id = ProviderMessageId(generateMessageId());
      const event: WebChatOutboundEvent = {
        id,
        sessionId: message.chatId,
        text: message.text,
        outboxKey: message.outboxKey,
        sentAt: clock.now(),
      };

      if (historyLimit > 0) {
        // Map insertion order doubles as LRU order: re-insert on every send, evict the oldest.
        const sessionHistory = history.get(message.chatId) ?? [];
        history.delete(message.chatId);
        history.set(message.chatId, sessionHistory);
        while (history.size > maxHistorySessions) {
          const oldest = history.keys().next();
          if (oldest.done) {
            break;
          }
          history.delete(oldest.value);
        }
        if (sessionHistory.length >= historyLimit) {
          sessionHistory.shift();
        }
        sessionHistory.push(event);
      }

      const sessionSubs = subscribers.get(message.chatId);
      if (sessionSubs) {
        for (const queue of sessionSubs) {
          pushToSubscriber(queue, event);
        }
      }

      return ok({ providerMessageId: id });
    },

    subscribe(
      sessionId: string,
      options?: { signal?: AbortSignal },
    ): AsyncIterableIterator<WebChatOutboundEvent> {
      const queue: SubscriberQueue = {
        buffer: [],
        waiters: [],
        closed: false,
      };

      let sessionSubs = subscribers.get(sessionId);
      if (!sessionSubs) {
        sessionSubs = new Set();
        subscribers.set(sessionId, sessionSubs);
      }
      sessionSubs.add(queue);

      const close = (): void => {
        if (queue.closed) {
          return;
        }
        queue.closed = true;
        options?.signal?.removeEventListener("abort", close);
        const subs = subscribers.get(sessionId);
        if (subs) {
          subs.delete(queue);
          if (subs.size === 0) {
            subscribers.delete(sessionId);
          }
        }
        while (queue.waiters.length > 0) {
          const waiter = queue.waiters.shift();
          waiter?.({ value: undefined, done: true });
        }
      };

      if (options?.signal) {
        if (options.signal.aborted) {
          close();
        } else {
          options.signal.addEventListener("abort", close, { once: true });
        }
      }

      const iterator: AsyncIterableIterator<WebChatOutboundEvent> = {
        [Symbol.asyncIterator]() {
          return iterator;
        },
        next(): Promise<IteratorResult<WebChatOutboundEvent>> {
          const buffered = queue.buffer.shift();
          if (buffered) {
            return Promise.resolve({ value: buffered, done: false });
          }
          if (queue.closed) {
            return Promise.resolve({ value: undefined, done: true });
          }
          return new Promise<IteratorResult<WebChatOutboundEvent>>((resolve) => {
            queue.waiters.push(resolve);
          });
        },
        return(): Promise<IteratorResult<WebChatOutboundEvent>> {
          close();
          return Promise.resolve({ value: undefined, done: true });
        },
        throw(error?: unknown): Promise<IteratorResult<WebChatOutboundEvent>> {
          close();
          return Promise.reject(error);
        },
      };

      return iterator;
    },

    getHistory(sessionId: string): readonly WebChatOutboundEvent[] {
      return history.get(sessionId) ?? [];
    },

    async serviceWindow(_chatId: string): Promise<{ open: boolean; closesAt: Date | null }> {
      return { open: true, closesAt: null };
    },
  };
}
