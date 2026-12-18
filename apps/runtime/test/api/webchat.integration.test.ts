import { randomUUID } from "node:crypto";
import { createWebChatChannel } from "@keel/channels";
import { OutboxKey } from "@keel/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApiApp } from "../../src/roles/api/app.js";
import { createIntake } from "../../src/roles/api/intake.js";
import type { WebChatRouteOptions } from "../../src/roles/api/webchat.js";
import { type IntakeTestDb, silentLogger, startIntakeDb, workflows } from "./helpers.js";

const SECRET = "webchat-session-secret-for-tests-0001";
const ORIGIN = "https://chat.demo-academy.test";

const DEFAULTS: WebChatRouteOptions = {
  messagesPerMinute: 6,
  turnsPerSession: 20,
  maxActiveSessions: 20,
  sessionsPerIpPerDay: 5,
  turnsPerIpPerDay: 40,
  globalMessagesPerMinute: 50,
  clientIpHeader: "x-forwarded-for",
  allowedOrigin: ORIGIN,
};

describe("web chat routes against real Postgres", () => {
  let t: IntakeTestDb;

  beforeAll(async () => {
    t = await startIntakeDb();
  }, 180_000);

  afterAll(async () => {
    await t?.stop();
  });

  function setup(options: Partial<WebChatRouteOptions> = {}) {
    let now = Date.parse("2026-12-18T03:00:00Z");
    const clock = { now: () => new Date(now) };
    const channel = createWebChatChannel({
      sessionSecret: SECRET,
      clock,
      allowedOrigin: ORIGIN,
      // Match the shared adapter, which may have no IP resolver.
    });
    const intake = createIntake({
      sql: t.db.sql,
      release: "r-web",
      staffTelegramUserIds: new Set(),
    });
    const app = createApiApp({
      db: t.db,
      release: "r-web",
      isReady: () => true,
      webChat: {
        channel,
        intake,
        sql: t.db.sql,
        counterKey: SECRET,
        logger: silentLogger,
        clock,
        options: { ...DEFAULTS, ...options },
      },
    });

    const startSession = async (ip: string, origin = ORIGIN) =>
      app.request("/chat/session", {
        method: "POST",
        headers: { origin, "x-forwarded-for": `203.0.113.250, ${ip}` },
      });
    const session = async (ip: string) => {
      const response = await startSession(ip);
      expect(response.status).toBe(200);
      return (await response.json()) as { token: string; sessionId: string };
    };
    const message = (token: string | undefined, ip: string, text = "Kapan kelas Python?") =>
      app.request("/chat/messages", {
        method: "POST",
        headers: {
          origin: ORIGIN,
          "content-type": "application/json",
          "x-forwarded-for": ip,
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ messageId: randomUUID(), text, website: "" }),
      });
    return {
      app,
      channel,
      advance: (ms: number) => {
        now += ms;
      },
      startSession,
      session,
      message,
    };
  }

  it("serves the UI pointed at the /chat endpoints", async () => {
    const { app } = setup();
    const response = await app.request("/chat");
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('"messagesUrl":"/chat/messages"');
    expect(html).toContain('"eventsUrl":"/chat/stream"');
    expect(html).not.toContain('searchParams.set("token"');
    expect(html).toContain("data.streamId");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("accepts a message from a valid session and enqueues a chat turn", async () => {
    const s = setup();
    const { token, sessionId } = await s.session("198.51.100.1");
    expect((await s.message(token, "198.51.100.1")).status).toBe(400); // under 2 s: bot filter
    s.advance(2_000);
    expect((await s.message(undefined, "198.51.100.1")).status).toBe(401);
    expect((await s.message(token, "198.51.100.99")).status).toBe(401); // token bound to the IP
    const accepted = await s.message(token, "198.51.100.1");
    expect(accepted.status).toBe(202);
    const wfs = await workflows(t.db, `web:${sessionId}:%`);
    expect(wfs).toHaveLength(1);
    expect(wfs[0]).toMatchObject({ queue: "chat", partition: `web:${sessionId}` });
  });

  it("rejects a session request from another origin", async () => {
    const s = setup();
    expect((await s.startSession("198.51.100.2", "https://evil.example")).status).toBe(403);
  });

  it("limits messages per minute and turns per session", async () => {
    const s = setup({ messagesPerMinute: 2, turnsPerSession: 3 });
    const { token } = await s.session("198.51.100.3");
    s.advance(2_000);
    expect((await s.message(token, "198.51.100.3")).status).toBe(202);
    expect((await s.message(token, "198.51.100.3")).status).toBe(202);
    const limited = await s.message(token, "198.51.100.3");
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);

    s.advance(60_000);
    expect((await s.message(token, "198.51.100.3")).status).toBe(202);
    const exhausted = await s.message(token, "198.51.100.3");
    expect(exhausted.status).toBe(429);
    expect(exhausted.headers.get("retry-after")).toBe("1");
    expect(await exhausted.json()).toEqual({
      error: "session_limit_reached",
      action: "start_new_session",
    });
  });

  it("caps web chat globally per minute so other channels keep capacity", async () => {
    const s = setup({ globalMessagesPerMinute: 2 });
    const a = await s.session("198.51.100.4");
    const b = await s.session("198.51.100.5");
    s.advance(2_000);
    expect((await s.message(a.token, "198.51.100.4")).status).toBe(202);
    expect((await s.message(b.token, "198.51.100.5")).status).toBe(202);
    const busy = await s.message(a.token, "198.51.100.4");
    expect(busy.status).toBe(429);
    expect(await busy.json()).toEqual({ error: "busy" });
  });

  it("caps new sessions per client address per day, keying IPv6 by /64", async () => {
    const s = setup({ sessionsPerIpPerDay: 2 });
    expect((await s.startSession("2001:db8:1:2::10")).status).toBe(200);
    expect((await s.startSession("2001:db8:1:2:ffff::1")).status).toBe(200);
    const limited = await s.startSession("2001:db8:1:2::abcd");
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await s.startSession("2001:db8:1:3::10")).status).toBe(200);
  });

  it("shares one global counter across spoofed forwarded headers when no header is trusted", async () => {
    const s = setup({ clientIpHeader: "", sessionsPerIpPerDay: 1 });
    const { token } = await s.session("198.51.100.8");
    expect((await s.startSession("198.51.100.9")).status).toBe(429);
    s.advance(2000);
    expect((await s.message(token, "203.0.113.20")).status).toBe(202);
  });

  it("rejects missing IP binding, missing Origin, cross-origin streams and oversized requests", async () => {
    const s = setup();
    const { token, sessionId } = await s.session("198.51.100.10");
    const headers = { authorization: `Bearer ${token}`, origin: ORIGIN };
    s.advance(2000);
    expect((await s.message(token, "invalid")).status).toBe(401);
    expect((await s.app.request("/chat/stream", { headers })).status).toBe(401);
    expect(
      (
        await s.app.request("/chat/stream", {
          headers: {
            ...headers,
            "x-forwarded-for": "198.51.100.10",
            origin: "https://evil.example",
          },
        })
      ).status,
    ).toBe(403);
    expect((await s.app.request("/chat/session", { method: "POST" })).status).toBe(403);
    expect((await s.message(token, "198.51.100.10", "x".repeat(8193))).status).toBe(413);
    expect((await s.message(token, "198.51.100.10", "x".repeat(1001))).status).toBe(400);
    expect(await workflows(t.db, `web:${sessionId}:%`)).toHaveLength(0);
  });

  it("frees idle slots after ten minutes and enforces daily turns across sessions", async () => {
    const s = setup({ maxActiveSessions: 1, turnsPerIpPerDay: 1 });
    const ip = "198.51.100.11";
    const a = await s.session(ip);
    s.advance(2000);
    expect((await s.message(a.token, ip)).status).toBe(202);
    expect((await s.startSession(ip)).status).toBe(429);
    s.advance(600_001);
    const b = await s.session(ip);
    s.advance(2000);
    const response = await s.message(b.token, ip);
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error: "daily_turn_limit" });
  });

  it("streams replies to the session over SSE", async () => {
    const s = setup();
    const subscribe = vi.spyOn(s.channel, "subscribe");
    const started = await s.startSession("198.51.100.6");
    const { sessionId, streamId } = (await started.json()) as {
      sessionId: string;
      streamId: string;
    };
    const cookie = started.headers.get("set-cookie") ?? "";
    expect(cookie).toContain(`Path=/chat/stream/${streamId}`);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("SameSite=Strict");
    expect(started.headers.get("cache-control")).toBe("no-store");
    expect((await s.app.request("/chat/stream?token=bad")).status).toBe(401);
    const response = await s.app.request(`/chat/stream/${streamId}`, {
      headers: {
        cookie: cookie.split(";")[0] ?? "",
        "x-forwarded-for": "198.51.100.6",
        origin: ORIGIN,
      },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let text = decoder.decode((await reader.read()).value);
    await s.channel.send({
      chatId: sessionId,
      text: "Kelas Python mulai Senin.",
      outboxKey: OutboxKey("reply:x"),
    });
    while (!text.includes("Kelas Python")) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += decoder.decode(chunk.value);
    }
    expect(text).toContain("event: message");
    expect(text).toContain("Kelas Python mulai Senin.");
    await reader.cancel();
    expect(subscribe.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });
});
