import { createHmac, randomUUID } from "node:crypto";
import {
  createTokenBucketRateLimiter,
  formatWebChatSseEvent,
  WEB_CHAT_HTML,
  type WebChatChannel,
} from "@keel/channels";
import { type Clock, type RawInbound, systemClock } from "@keel/core";
import type { Queryable } from "@keel/db/repos";
import type { Logger } from "@keel/observability";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getCookie, setCookie } from "hono/cookie";
import { stream } from "hono/streaming";
import { clientIpFromHeader, ipRateLimitKey } from "./client-ip.js";
import type { Intake } from "./intake.js";

/** RND 6.8: web chat bodies are at most 8 KB. */
export const WEBCHAT_BODY_LIMIT_BYTES = 8 * 1024;

export interface WebChatRouteOptions {
  messagesPerMinute: number;
  turnsPerSession: number;
  maxActiveSessions: number;
  sessionsPerIpPerDay: number;
  turnsPerIpPerDay: number;
  globalMessagesPerMinute: number;
  /** Trusted ingress header with the client address; unset makes per-IP limits global. */
  clientIpHeader?: string;
  /** Required `Origin` for session and message requests. */
  allowedOrigin?: string;
}

export interface WebChatRouteDeps {
  channel: WebChatChannel;
  intake: Intake;
  /** For the daily counters in `app.usage_counters`, which survive restarts. */
  sql: Queryable;
  /** Keys the hash of client addresses stored in the daily counters. */
  counterKey: string;
  options: WebChatRouteOptions;
  logger: Logger;
  clock?: Clock;
  shutdown?: AbortSignal;
}

type Rejection = { status: 429; error: string; retryAfterMs?: number; action?: string };

function headersOf(c: Context): Record<string, string> {
  const headers: Record<string, string> = {};
  c.req.raw.headers.forEach((value, key) => {
    headers[key] = value;
  });
  return headers;
}

function reject(c: Context, rejection: Rejection): Response {
  c.header("Retry-After", String(Math.max(1, Math.ceil((rejection.retryAfterMs ?? 0) / 1000))));
  return c.json(
    { error: rejection.error, ...(rejection.action ? { action: rejection.action } : {}) },
    rejection.status,
  );
}

/** Seconds until the next UTC midnight, for `Retry-After` on daily counters. */
const msUntilNextUtcDay = (now: Date) =>
  Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1) - now.getTime();

/**
 * Web chat routes (RND 6.8), mounted under a base path such as `/chat`:
 * `GET /` (UI), `POST /session`, `POST /messages`, `GET /stream` (SSE; `/events` alias).
 *
 * Limits: an 8 KB body cap, the session token, Origin and honeypot checks (adapter), 6 messages
 * per minute and 20 turns per session, 20 active sessions, a global per-minute cap that leaves
 * model capacity for Telegram and WhatsApp, and daily per-IP caps on sessions and turns kept in
 * `app.usage_counters`. EventSource uses a path-scoped HttpOnly cookie. The URL carries
 * only a random selector so separate tabs never connect to another tab's stream.
 */
export function createWebChatRoutes(basePath: string, deps: WebChatRouteDeps): Hono {
  const clock = deps.clock ?? systemClock;
  const { options, channel, logger } = deps;
  // Track ten-minute activity independently from the two-hour turn allowance (QA #32).
  const active = new Map<string, number>();
  const streams = new Map<string, AbortController>();
  function admit(sessionId: string, expiresAt: Date) {
    const now = clock.now().getTime();
    for (const [id, until] of active) {
      if (until > now) continue;
      active.delete(id);
      streams.get(id)?.abort();
      streams.delete(id);
    }
    if (!active.has(sessionId) && active.size >= options.maxActiveSessions) {
      return {
        allowed: false,
        reason: "too_many_sessions",
        retryAfterMs: Math.min(...active.values()) - now,
      } as const;
    }
    active.set(sessionId, Math.min(expiresAt.getTime(), now + 600_000));
    return { allowed: true } as const;
  }
  const limits = createTokenBucketRateLimiter({
    capacity: options.messagesPerMinute,
    refillTokens: options.messagesPerMinute,
    refillIntervalMs: 60_000,
    maxTotal: options.turnsPerSession,
    clock,
  });
  const global = createTokenBucketRateLimiter({
    capacity: options.globalMessagesPerMinute,
    refillTokens: options.globalMessagesPerMinute,
    refillIntervalMs: 60_000,
    clock,
  });
  const expectedOrigin = (c: Context) =>
    options.allowedOrigin?.replace(/\/+$/, "") ?? new URL(c.req.url).origin;
  const clientIp = (headers: Readonly<Record<string, string | undefined>>) =>
    options.clientIpHeader
      ? clientIpFromHeader(headers[options.clientIpHeader.toLowerCase()])
      : undefined;

  // The shared send adapter may have no IP resolver. Enforce the binding here for both
  // messages and streams, including requests where a previously present address disappears.
  function authenticate(c: Context, ip: string | undefined, cookie?: string) {
    const token =
      cookie ??
      /^Bearer\s+(\S+)$/i.exec(c.req.header("authorization") ?? "")?.[1] ??
      c.req.header("x-webchat-token")?.trim();
    if (!token) return undefined;
    const result = channel.verifySessionToken(token, ip ? { clientIp: ip } : {});
    if (!result.ok || Boolean(result.value.ipHash) !== Boolean(ip)) return undefined;
    return result.value;
  }

  /** Hashed so raw addresses never reach the database. */
  const ipCounterId = (ip: string | undefined) =>
    ip === undefined
      ? "global"
      : createHmac("sha256", deps.counterKey)
          .update(`webchat-ip:${ipRateLimitKey(ip)}`)
          .digest("base64url")
          .slice(0, 22);

  /** Atomically takes one unit of a daily counter; false once the limit is reached. */
  async function takeDaily(counter: string, limit: number): Promise<boolean> {
    const period = clock.now().toISOString().slice(0, 10);
    const rows = await deps.sql`
      insert into app.usage_counters (counter, period, value, updated_at)
      values (${counter}, ${period}, 1, now())
      on conflict (counter, period) do update
        set value = app.usage_counters.value + 1, updated_at = now()
        where app.usage_counters.value < ${limit}
      returning value`;
    return rows.length > 0;
  }

  const app = new Hono();
  const html = WEB_CHAT_HTML.replace(
    'streamUrl.searchParams.set("token", token);',
    'streamUrl.pathname += "/" + data.streamId;',
  ).replace(
    '<script type="module">',
    `<script>window.KEEL_WEBCHAT_CONFIG=${JSON.stringify({
      sessionUrl: `${basePath}/session`,
      messagesUrl: `${basePath}/messages`,
      eventsUrl: `${basePath}/stream`,
    })};</script>\n    <script type="module">`,
  );

  if (html.includes('searchParams.set("token"')) throw new Error("Unsafe web chat stream URL");
  app.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    await next();
  });

  app.get("/", (c) => c.html(html));

  const limitBody = bodyLimit({
    maxSize: WEBCHAT_BODY_LIMIT_BYTES,
    onError: (c) => c.json({ error: "payload_too_large" }, 413),
  });

  app.post("/session", limitBody, async (c) => {
    const headers = headersOf(c);
    if (headers.origin !== expectedOrigin(c)) {
      return c.json({ error: "forbidden_origin" }, 403);
    }
    const ip = clientIp(headers);
    if (!(await takeDaily(`webchat_sessions:${ipCounterId(ip)}`, options.sessionsPerIpPerDay))) {
      return reject(c, {
        status: 429,
        error: "daily_session_limit",
        retryAfterMs: msUntilNextUtcDay(clock.now()),
      });
    }
    const session = channel.issueSessionToken(ip === undefined ? {} : { clientIp: ip });
    const admission = admit(session.sessionId, session.expiresAt);
    if (!admission.allowed) {
      return reject(c, {
        status: 429,
        error: "too_many_sessions",
        retryAfterMs: admission.retryAfterMs,
      });
    }
    const streamId = randomUUID();
    setCookie(c, "keel_stream", session.token, {
      path: `${basePath}/stream/${streamId}`,
      httpOnly: true,
      secure: expectedOrigin(c).startsWith("https:"),
      sameSite: "Strict",
      maxAge: Math.floor((session.expiresAt.getTime() - session.issuedAt.getTime()) / 1000),
    });
    return c.json({
      streamId,
      token: session.token,
      sessionId: session.sessionId,
      expiresAt: session.expiresAt.toISOString(),
    });
  });

  app.post("/messages", limitBody, async (c) => {
    const headers = headersOf(c);
    if (headers.origin !== expectedOrigin(c)) return c.json({ error: "forbidden_origin" }, 403);
    const ip = clientIp(headers);
    const session = authenticate(c, ip);
    if (!session) return c.json({ error: "unauthorized" }, 401);
    const raw: RawInbound = { headers, body: new Uint8Array(await c.req.arrayBuffer()) };
    const parsed = await channel.verifyAndParse(raw);
    if (!parsed.ok) {
      return parsed.error.kind === "bad_signature"
        ? c.json({ error: "unauthorized" }, 401)
        : c.json({ error: "bad_request" }, 400);
    }
    const [event] = parsed.value;
    if (event?.type !== "message") return c.json({ error: "bad_request" }, 400);

    if (session.sessionId !== event.chatId) return c.json({ error: "unauthorized" }, 401);
    const admission = admit(session.sessionId, session.expiresAt);
    if (!admission.allowed) {
      return reject(c, {
        status: 429,
        error: admission.reason,
        retryAfterMs: admission.retryAfterMs,
      });
    }
    const perSession = limits.consume(event.chatId);
    if (!perSession.allowed) {
      return perSession.reason === "session_limit_reached"
        ? reject(c, { status: 429, error: "session_limit_reached", action: "start_new_session" })
        : reject(c, {
            status: 429,
            error: perSession.reason,
            retryAfterMs: perSession.retryAfterMs,
          });
    }
    const overall = global.consume("web");
    if (!overall.allowed) {
      return reject(c, { status: 429, error: "busy", retryAfterMs: overall.retryAfterMs });
    }
    if (!(await takeDaily(`webchat_turns:${ipCounterId(ip)}`, options.turnsPerIpPerDay))) {
      return reject(c, {
        status: 429,
        error: "daily_turn_limit",
        retryAfterMs: msUntilNextUtcDay(clock.now()),
      });
    }

    try {
      const [outcome] = await deps.intake.ingest([event]);
      return c.json({ status: outcome?.kind === "duplicate" ? "duplicate" : "accepted" }, 202);
    } catch {
      logger.error({ channel: "web" }, "web chat intake failed");
      return c.json({ error: "intake_failed" }, 500);
    }
  });

  const streamHandler = (c: Context) => {
    if (c.req.method === "HEAD") return c.body(null, 405);
    const origin = c.req.header("origin");
    if (origin !== undefined && origin !== expectedOrigin(c)) {
      return c.json({ error: "forbidden_origin" }, 403);
    }
    const cookie = c.req.param("streamId") ? getCookie(c, "keel_stream") : undefined;
    const session = authenticate(c, clientIp(headersOf(c)), cookie);
    if (!session) return c.json({ error: "unauthorized" }, 401);
    const { sessionId } = session;
    const admission = admit(sessionId, session.expiresAt);
    if (!admission.allowed) {
      return reject(c, {
        status: 429,
        error: admission.reason,
        retryAfterMs: admission.retryAfterMs,
      });
    }
    streams.get(sessionId)?.abort();
    const controller = new AbortController();
    streams.set(sessionId, controller);
    c.header("Content-Type", "text/event-stream");
    c.header("Connection", "keep-alive");
    return stream(c, async (out) => {
      const signal = AbortSignal.any([
        controller.signal,
        c.req.raw.signal,
        ...(deps.shutdown ? [deps.shutdown] : []),
      ]);
      out.onAbort(() => controller.abort());
      const expiresIn = session.expiresAt.getTime() - clock.now().getTime();
      const expiry = setTimeout(() => controller.abort(), Math.max(0, expiresIn));
      try {
        const subscription = channel.subscribe(sessionId, { signal });
        await out.write(": connected\n\n");
        for await (const event of subscription) {
          await out.write(formatWebChatSseEvent(event));
        }
      } finally {
        controller.abort();
        if (streams.get(sessionId) === controller) streams.delete(sessionId);
        clearTimeout(expiry);
      }
    });
  };
  app.get("/stream/:streamId", streamHandler);
  app.get("/stream", streamHandler);
  app.get("/events", streamHandler);

  return app;
}
