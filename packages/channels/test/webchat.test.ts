import { readFileSync } from "node:fs";
import { type Clock, OutboxKey } from "@keel/core";
import { describe, expect, it } from "vitest";
import {
  createTokenBucketRateLimiter,
  createWebChatChannel,
  createWebChatLimits,
  formatWebChatSseEvent,
  verifyWebChatSessionToken,
  WEB_CHAT_HTML,
  WEB_CHAT_HTML_URL,
  type WebChatOutboundEvent,
} from "../src/index.js";

const SESSION_SECRET = "webchat-test-secret-key-0123456789";
const webchatFixtureBytes = readFileSync(
  new URL("./fixtures/webchat-message.json", import.meta.url),
);

function createFakeClock(initialMs: number): { clock: Clock; advance(ms: number): void } {
  let nowMs = initialMs;
  return {
    clock: { now: () => new Date(nowMs) },
    advance(ms: number) {
      nowMs += ms;
    },
  };
}

describe("Web Chat channel", () => {
  it("issues and verifies signed session tokens, enforcing expiry and IP binding", () => {
    const { clock, advance } = createFakeClock(Date.parse("2026-12-17T10:00:00Z"));
    const channel = createWebChatChannel({
      sessionSecret: SESSION_SECRET,
      clock,
      sessionTtlMs: 60_000,
    });

    const session = channel.issueSessionToken({ clientIp: "203.0.113.10" });
    expect(session.expiresAt.getTime() - session.issuedAt.getTime()).toBe(60_000);

    const valid = channel.verifySessionToken(session.token, { clientIp: "203.0.113.10" });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.value.sessionId).toBe(session.sessionId);
    }

    // Wrong IP fails ip_mismatch
    expect(channel.verifySessionToken(session.token, { clientIp: "203.0.113.99" })).toEqual({
      ok: false,
      error: { kind: "ip_mismatch" },
    });

    // Tampered token fails invalid
    expect(channel.verifySessionToken(`${session.token}tamper`)).toEqual({
      ok: false,
      error: { kind: "invalid" },
    });

    // Advance past expiry -> expired
    advance(60_000);
    expect(channel.verifySessionToken(session.token)).toEqual({
      ok: false,
      error: { kind: "expired" },
    });
  });

  it("ingests JSON POST messages with valid Bearer tokens and rejects expired or honeypot payloads", async () => {
    const { clock, advance } = createFakeClock(Date.parse("2026-12-17T10:00:00Z"));
    const channel = createWebChatChannel({
      sessionSecret: SESSION_SECRET,
      clock,
      sessionTtlMs: 60_000,
      minSessionAgeMs: 2_000,
    });

    const session = channel.issueSessionToken({ sessionId: "sess-demo-01" });

    // Too soon after session issuance (< 2 s bot filter)
    const tooFast = await channel.verifyAndParse({
      headers: { Authorization: `Bearer ${session.token}` },
      body: webchatFixtureBytes,
    });
    expect(tooFast.ok).toBe(false);
    if (!tooFast.ok) {
      expect(tooFast.error.kind).toBe("malformed");
    }

    advance(3_000);
    const accepted = await channel.verifyAndParse({
      headers: { Authorization: `Bearer ${session.token}` },
      body: webchatFixtureBytes,
    });
    expect(accepted).toEqual({
      ok: true,
      value: [
        {
          type: "message",
          channel: "web",
          accountId: "web",
          chatId: "sess-demo-01",
          eventKey: "sess-demo-01:11111111-2222-4333-8444-555555555555",
          providerMessageId: "11111111-2222-4333-8444-555555555555",
          senderId: "sess-demo-01",
          text: "Hi, what courses are open this month?",
          receivedAt: new Date("2026-12-17T10:00:03Z"),
        },
      ],
    });

    // Honeypot triggered
    const botBody = Buffer.from(
      JSON.stringify({
        messageId: "11111111-2222-4333-8444-555555555556",
        text: "Buy cheap spam",
        website: "https://spam.example",
      }),
    );
    const botResult = await channel.verifyAndParse({
      headers: { "X-Webchat-Token": session.token },
      body: botBody,
    });
    expect(botResult.ok).toBe(false);
    if (!botResult.ok) {
      expect(botResult.error.kind).toBe("malformed");
    }

    // Expired token -> bad_signature
    advance(60_000);
    const expiredResult = await channel.verifyAndParse({
      headers: { Authorization: `Bearer ${session.token}` },
      body: webchatFixtureBytes,
    });
    expect(expiredResult).toEqual({ ok: false, error: { kind: "bad_signature" } });
  });

  it("delivers outbound messages via subscribe(sessionId) async iterator with session isolation", async () => {
    const { clock } = createFakeClock(Date.parse("2026-12-17T10:15:00Z"));
    let seq = 0;
    const channel = createWebChatChannel({
      sessionSecret: SESSION_SECRET,
      clock,
      generateMessageId: () => `web-out-${++seq}`,
    });

    const controller = new AbortController();
    const streamA = channel.subscribe("sess-A", { signal: controller.signal });
    const streamB = channel.subscribe("sess-B");

    const receivedA: WebChatOutboundEvent[] = [];
    const readerA = (async () => {
      for await (const event of streamA) {
        receivedA.push(event);
      }
    })();

    const send1 = await channel.send({
      chatId: "sess-A",
      text: "Hello session A!",
      outboxKey: OutboxKey("reply:a1"),
    });
    expect(send1).toEqual({ ok: true, value: { providerMessageId: "web-out-1" } });

    await channel.send({
      chatId: "sess-B",
      text: "Hello session B!",
      outboxKey: OutboxKey("reply:b1"),
    });

    await channel.send({
      chatId: "sess-A",
      text: "Second message for A",
      outboxKey: OutboxKey("reply:a2"),
    });

    // Close streamA via AbortSignal
    controller.abort();
    await readerA;

    expect(receivedA.map((e) => e.text)).toEqual(["Hello session A!", "Second message for A"]);
    expect(channel.getHistory("sess-A")).toHaveLength(2);

    // Verify streamB only saw its own message
    const firstB = await streamB.next();
    expect(firstB.done).toBe(false);
    if (!firstB.done) {
      expect(firstB.value.text).toBe("Hello session B!");
      const sseFrame = formatWebChatSseEvent(firstB.value);
      expect(sseFrame).toContain("id: web-out-2\n");
      expect(sseFrame).toContain("event: message\n");
      expect(sseFrame).toContain('"text":"Hello session B!"');
    }
    await streamB.return?.();
  });

  it("enforces per-session token bucket rate limits and total turn caps", () => {
    const { clock, advance } = createFakeClock(Date.parse("2026-12-17T11:00:00Z"));
    const limiter = createTokenBucketRateLimiter({
      capacity: 3,
      refillTokens: 3,
      refillIntervalMs: 60_000,
      maxTotal: 5,
      idleEvictMs: 120_000,
      clock,
    });

    expect(limiter.consume("sess-1")).toMatchObject({ allowed: true, remaining: 2, totalUsed: 1 });
    expect(limiter.consume("sess-1")).toMatchObject({ allowed: true, remaining: 1, totalUsed: 2 });
    expect(limiter.consume("sess-1")).toMatchObject({ allowed: true, remaining: 0, totalUsed: 3 });

    const denied = limiter.consume("sess-1");
    expect(denied.allowed).toBe(false);
    if (!denied.allowed) {
      expect(denied.reason).toBe("rate_limited");
      expect(denied.retryAfterMs).toBe(20_000);
    }

    // Separate session is unaffected
    expect(limiter.consume("sess-2")).toMatchObject({ allowed: true, remaining: 2, totalUsed: 1 });

    // Refill 2 tokens after 40 seconds
    advance(40_000);
    expect(limiter.consume("sess-1")).toMatchObject({ allowed: true, totalUsed: 4 });
    expect(limiter.consume("sess-1")).toMatchObject({ allowed: true, totalUsed: 5 });

    // Hit maxTotal (5 turns) even after full refill
    advance(60_000);
    const capped = limiter.consume("sess-1");
    expect(capped).toMatchObject({
      allowed: false,
      reason: "session_limit_reached",
      totalUsed: 5,
    });

    // Idle eviction cleans up stale buckets
    advance(120_000);
    expect(limiter.prune()).toBe(2);
    expect(limiter.size).toBe(0);
  });

  it("keeps static web/index.html in exact sync with exported WEB_CHAT_HTML", () => {
    const diskHtml = readFileSync(WEB_CHAT_HTML_URL, "utf8");
    expect(WEB_CHAT_HTML).toBe(diskHtml);
    expect(WEB_CHAT_HTML).toContain("Demo Academy");
    expect(WEB_CHAT_HTML).toContain("/webchat/session");
    expect(WEB_CHAT_HTML).toContain("/webchat/messages");
    expect(WEB_CHAT_HTML).toContain("/webchat/events");
  });
  it("rejects forged tokens: alg none, extra parts, other secret, edited claims", () => {
    const { clock } = createFakeClock(Date.parse("2026-12-17T10:00:00Z"));
    const channel = createWebChatChannel({ sessionSecret: SESSION_SECRET, clock });
    const session = channel.issueSessionToken({ sessionId: "sess-forge" });
    const [payload, sig] = session.token.split(".");
    const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const otherSecret = createWebChatChannel({
      sessionSecret: "another-secret-0123456789abcdefghij",
      clock,
    });

    const forged = [
      `${payload}.`,
      `${payload}`,
      `${b64({ alg: "none", typ: "JWT" })}.${payload}.`,
      `${b64({ alg: "HS256" })}.${payload}.${sig}`,
      `${b64({ sid: "sess-forge", iat: 0, exp: 9_999_999_999_999 })}.${sig}`,
      otherSecret.issueSessionToken({ sessionId: "sess-forge" }).token,
      "",
    ];
    for (const token of forged) {
      expect(channel.verifySessionToken(token)).toEqual({ ok: false, error: { kind: "invalid" } });
    }
    expect(verifyWebChatSessionToken(session.token, { sessionSecret: "" })).toEqual({
      ok: false,
      error: { kind: "invalid" },
    });
  });

  it("refuses a short session secret and applies the 2 s bot filter by default", async () => {
    expect(() => createWebChatChannel({ sessionSecret: "too-short" })).toThrow(/at least 32/);

    const { clock, advance } = createFakeClock(Date.parse("2026-12-17T10:00:00Z"));
    const channel = createWebChatChannel({ sessionSecret: SESSION_SECRET, clock });
    const session = channel.issueSessionToken();
    const raw = {
      headers: { Authorization: `Bearer ${session.token}` },
      body: webchatFixtureBytes,
    };

    advance(1_999);
    expect((await channel.verifyAndParse(raw)).ok).toBe(false);
    advance(1);
    expect((await channel.verifyAndParse(raw)).ok).toBe(true);
  });

  it("enforces Origin and binds the token to the client address from the trusted header", async () => {
    const { clock, advance } = createFakeClock(Date.parse("2026-12-17T10:00:00Z"));
    const channel = createWebChatChannel({
      sessionSecret: SESSION_SECRET,
      clock,
      allowedOrigin: "https://chat.demo-academy.example/",
      resolveClientIp: (raw) => raw.headers["x-keel-client-ip"],
    });
    const session = channel.issueSessionToken({ clientIp: "203.0.113.10" });
    advance(5_000);
    const headers = {
      Authorization: `Bearer ${session.token}`,
      Origin: "https://chat.demo-academy.example",
      "x-keel-client-ip": "203.0.113.10",
    };

    expect((await channel.verifyAndParse({ headers, body: webchatFixtureBytes })).ok).toBe(true);
    for (const changed of [
      { ...headers, Origin: "https://evil.example" },
      { ...headers, Origin: undefined },
      { ...headers, "x-keel-client-ip": "198.51.100.7" },
    ]) {
      expect(await channel.verifyAndParse({ headers: changed, body: webchatFixtureBytes })).toEqual(
        {
          ok: false,
          error: { kind: "bad_signature" },
        },
      );
    }
  });

  it("rejects oversized, empty and non-UUID messages", async () => {
    const { clock, advance } = createFakeClock(Date.parse("2026-12-17T10:00:00Z"));
    const channel = createWebChatChannel({ sessionSecret: SESSION_SECRET, clock });
    const session = channel.issueSessionToken();
    advance(5_000);
    const headers = { Authorization: `Bearer ${session.token}` };
    const body = (value: unknown) => Buffer.from(JSON.stringify(value));
    const messageId = "11111111-2222-4333-8444-555555555555";

    for (const payload of [
      { messageId, text: "a".repeat(1_001) },
      { messageId, text: "   " },
      { messageId: "abc:def", text: "hi" },
      { text: "hi" },
    ]) {
      const result = await channel.verifyAndParse({ headers, body: body(payload) });
      expect(result.ok === false && result.error.kind).toBe("malformed");
    }
    const exact = await channel.verifyAndParse({
      headers,
      body: body({ messageId, text: "a".repeat(1_000) }),
    });
    expect(exact.ok).toBe(true);
  });

  it("keeps outbound history for a bounded number of sessions", async () => {
    const channel = createWebChatChannel({ sessionSecret: SESSION_SECRET, maxHistorySessions: 2 });
    for (const sessionId of ["s1", "s2", "s1", "s3"]) {
      await channel.send({
        chatId: sessionId,
        text: "hi",
        outboxKey: OutboxKey(`reply:${sessionId}`),
      });
    }
    expect(channel.getHistory("s2")).toHaveLength(0);
    expect(channel.getHistory("s1")).toHaveLength(2);
    expect(channel.getHistory("s3")).toHaveLength(1);
  });

  it("applies the RND 6.8 web chat limits: 6 per minute, 20 turns, 20 active sessions", () => {
    const { clock, advance } = createFakeClock(Date.parse("2026-12-17T10:00:00Z"));
    const limits = createWebChatLimits({ clock });
    const expiresAt = new Date(clock.now().getTime() + 2 * 60 * 60 * 1000);

    for (let i = 0; i < 20; i += 1) {
      expect(limits.admitSession(`s${i}`, expiresAt)).toEqual({ allowed: true });
    }
    const refused = limits.admitSession("s20", expiresAt);
    expect(refused.allowed).toBe(false);
    expect(!refused.allowed && refused.retryAfterMs).toBe(2 * 60 * 60 * 1000);
    // Re-admitting an existing session does not count twice.
    expect(limits.admitSession("s0", expiresAt)).toEqual({ allowed: true });

    for (let i = 0; i < 6; i += 1) {
      expect(limits.consumeMessage("s0").allowed).toBe(true);
    }
    const burst = limits.consumeMessage("s0");
    expect(burst.allowed === false && burst.reason).toBe("rate_limited");
    expect(burst.retryAfterMs).toBe(10_000);

    let sent = 6;
    while (sent < 20) {
      advance(60_000);
      for (let i = 0; i < 6 && sent < 20; i += 1, sent += 1) {
        expect(limits.consumeMessage("s0").allowed).toBe(true);
      }
    }
    advance(60_000);
    const capped = limits.consumeMessage("s0");
    expect(capped.allowed === false && capped.reason).toBe("session_limit_reached");

    // Sessions expire and free their slots.
    advance(2 * 60 * 60 * 1000);
    expect(limits.activeSessions).toBe(0);
    expect(limits.admitSession("s20", new Date(clock.now().getTime() + 1_000))).toEqual({
      allowed: true,
    });
  });

  it("fails closed when the token bucket tracks too many keys", () => {
    const { clock, advance } = createFakeClock(0);
    const limiter = createTokenBucketRateLimiter({
      capacity: 1,
      refillTokens: 1,
      refillIntervalMs: 1_000,
      maxKeys: 2,
      idleEvictMs: 10_000,
      clock,
    });
    expect(limiter.consume("a").allowed).toBe(true);
    expect(limiter.consume("b").allowed).toBe(true);
    const third = limiter.consume("c");
    expect(third.allowed === false && third.reason).toBe("too_many_keys");
    advance(10_000);
    expect(limiter.consume("c").allowed).toBe(true);
    expect(limiter.size).toBe(1);
  });
});
