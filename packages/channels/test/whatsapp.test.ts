import { readFileSync } from "node:fs";
import { type Clock, isRetryableError, OutboxKey } from "@keel/core";
import { describe, expect, it, vi } from "vitest";
import {
  AmbiguousSendError,
  createWhatsAppChannel,
  isAmbiguousSendError,
  signWhatsAppPayload,
  verifyWhatsAppChallenge,
  verifyWhatsAppSignature,
} from "../src/index.js";

const APP_SECRET = "wa-test-app-secret-not-real";
const ACCESS_TOKEN = "wa-test-access-token";
const PHONE_NUMBER_ID = "105555550001234";
const VERIFY_TOKEN = "wa-test-verify-token";

const batchFixtureBytes = readFileSync(new URL("./fixtures/whatsapp-batch.json", import.meta.url));

function createFakeClock(initialMs: number): { clock: Clock; advance(ms: number): void } {
  let currentMs = initialMs;
  return {
    clock: { now: () => new Date(currentMs) },
    advance(ms: number) {
      currentMs += ms;
    },
  };
}

function makeCodeError(message: string, code: string, nested = false): Error {
  const leaf = Object.assign(new Error(message), { code });
  if (!nested) {
    return leaf;
  }
  return new TypeError("fetch failed", { cause: leaf });
}

describe("WhatsApp Cloud API channel", () => {
  it("verifies valid X-Hub-Signature-256 over raw bytes and rejects invalid signatures", async () => {
    const channel = createWhatsAppChannel({
      appSecret: APP_SECRET,
      accessToken: ACCESS_TOKEN,
      phoneNumberId: PHONE_NUMBER_ID,
      verifyToken: VERIFY_TOKEN,
    });

    const sig = signWhatsAppPayload(batchFixtureBytes, APP_SECRET);
    expect(verifyWhatsAppSignature(batchFixtureBytes, sig, APP_SECRET)).toBe(true);
    expect(verifyWhatsAppSignature(batchFixtureBytes, "sha256=deadbeef", APP_SECRET)).toBe(false);
    expect(verifyWhatsAppSignature(batchFixtureBytes, undefined, APP_SECRET)).toBe(false);

    // Tamper a single byte in the body after signing.
    const tampered = new Uint8Array(batchFixtureBytes);
    tampered[0] = (tampered[0] ?? 0) ^ 0x01;
    const badResult = await channel.verifyAndParse({
      headers: { "X-Hub-Signature-256": sig },
      body: tampered,
    });
    expect(badResult).toEqual({ ok: false, error: { kind: "bad_signature" } });
  });

  it("checks signature edge cases: exact bytes, prefix, length and hex case", () => {
    const sig = signWhatsAppPayload(batchFixtureBytes, APP_SECRET);
    const hex = sig.slice("sha256=".length);
    expect(
      verifyWhatsAppSignature(batchFixtureBytes, `sha256=${hex.toUpperCase()}`, APP_SECRET),
    ).toBe(true);
    expect(verifyWhatsAppSignature(batchFixtureBytes, hex, APP_SECRET)).toBe(false);
    expect(verifyWhatsAppSignature(batchFixtureBytes, `sha1=${hex}`, APP_SECRET)).toBe(false);
    expect(verifyWhatsAppSignature(batchFixtureBytes, `sha256=${hex}00`, APP_SECRET)).toBe(false);
    expect(verifyWhatsAppSignature(batchFixtureBytes, "sha256=", APP_SECRET)).toBe(false);
    expect(verifyWhatsAppSignature(batchFixtureBytes, `sha256=${"z".repeat(64)}`, APP_SECRET)).toBe(
      false,
    );
    // Re-serialised JSON has the same meaning but different bytes, so it must fail.
    const reserialised = Buffer.from(
      JSON.stringify(JSON.parse(batchFixtureBytes.toString("utf8"))),
    );
    expect(reserialised.equals(batchFixtureBytes)).toBe(false);
    expect(verifyWhatsAppSignature(reserialised, sig, APP_SECRET)).toBe(false);
  });

  it("refuses an empty app secret, which would make signatures forgeable", () => {
    expect(() =>
      createWhatsAppChannel({
        appSecret: "",
        accessToken: ACCESS_TOKEN,
        phoneNumberId: PHONE_NUMBER_ID,
      }),
    ).toThrow(/appSecret/);
  });

  it("ignores changes addressed to another phone number in the same business account", async () => {
    const channel = createWhatsAppChannel({
      appSecret: APP_SECRET,
      accessToken: ACCESS_TOKEN,
      phoneNumberId: "105555550009999",
    });
    const result = await channel.verifyAndParse({
      headers: { "x-hub-signature-256": signWhatsAppPayload(batchFixtureBytes, APP_SECRET) },
      body: batchFixtureBytes,
    });
    expect(result).toEqual({ ok: true, value: [] });
  });

  it("verifies GET subscription challenges and rejects invalid tokens or modes", () => {
    const channel = createWhatsAppChannel({
      appSecret: APP_SECRET,
      accessToken: ACCESS_TOKEN,
      phoneNumberId: PHONE_NUMBER_ID,
      verifyToken: VERIFY_TOKEN,
    });

    const params = new URLSearchParams({
      "hub.mode": "subscribe",
      "hub.verify_token": VERIFY_TOKEN,
      "hub.challenge": "challenge-98765",
    });
    expect(channel.verifyChallenge(params)).toEqual({ ok: true, value: "challenge-98765" });

    expect(
      verifyWhatsAppChallenge(
        {
          "hub.mode": "subscribe",
          "hub.verify_token": "wrong-token",
          "hub.challenge": "challenge-98765",
        },
        VERIFY_TOKEN,
      ),
    ).toEqual({ ok: false, error: { kind: "bad_signature" } });

    expect(
      verifyWhatsAppChallenge(
        {
          "hub.mode": "unsubscribe",
          "hub.verify_token": VERIFY_TOKEN,
          "hub.challenge": "challenge-98765",
        },
        VERIFY_TOKEN,
      ),
    ).toMatchObject({ ok: false, error: { kind: "malformed" } });
  });

  it("parses batched fixture payload with 2 messages and 3 statuses carrying outboxKey", async () => {
    const channel = createWhatsAppChannel({
      appSecret: APP_SECRET,
      accessToken: ACCESS_TOKEN,
      phoneNumberId: PHONE_NUMBER_ID,
    });

    const sig = signWhatsAppPayload(batchFixtureBytes, APP_SECRET);
    const result = await channel.verifyAndParse({
      headers: { "x-hub-signature-256": sig },
      body: batchFixtureBytes,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const messages = result.value.filter((event) => event.type === "message");
    const statuses = result.value.filter((event) => event.type === "status");

    expect(messages).toHaveLength(2);
    expect(statuses).toHaveLength(3);

    expect(messages[0]).toEqual({
      type: "message",
      channel: "whatsapp",
      accountId: PHONE_NUMBER_ID,
      chatId: "6281200001001",
      eventKey: "6281200001001:wamid.HBgNNjI4MTIwMDAwMTAwMRUCABIYFjNFQjA1QzFEM0M5QTlFMEI0RjEyAA==",
      providerMessageId: "wamid.HBgNNjI4MTIwMDAwMTAwMRUCABIYFjNFQjA1QzFEM0M5QTlFMEI0RjEyAA==",
      senderId: "6281200001001",
      text: "Halo, kapan jadwal kelas Python untuk minggu depan?",
      receivedAt: new Date(1765945200 * 1000),
    });

    expect(messages[1]?.text).toBe("Jadwal Kelas");
    expect(messages[1]?.eventKey).toBe(
      "6281200001002:wamid.HBgNNjI4MTIwMDAwMTAwMhUCABIYFjNFQjA4RkM0RTBBQzg2QzI3QjM0AA==",
    );

    expect(statuses.map((s) => [s.providerMessageId, s.status, s.outboxKey])).toEqual([
      ["wamid.OUT001", "sent", "reply:evt_101"],
      ["wamid.OUT001", "delivered", "reply:evt_101"],
      ["wamid.OUT002", "read", "retention:stu_42:2026-W50"],
    ]);
  });

  it("rejects unsupported webhook object types and malformed JSON", async () => {
    const channel = createWhatsAppChannel({
      appSecret: APP_SECRET,
      accessToken: ACCESS_TOKEN,
      phoneNumberId: PHONE_NUMBER_ID,
    });

    const otherBody = Buffer.from(JSON.stringify({ object: "instagram", entry: [] }));
    const unsupported = await channel.verifyAndParse({
      headers: { "X-Hub-Signature-256": signWhatsAppPayload(otherBody, APP_SECRET) },
      body: otherBody,
    });
    expect(unsupported.ok).toBe(false);
    if (!unsupported.ok) {
      expect(unsupported.error.kind).toBe("unsupported");
    }

    const brokenJson = Buffer.from("{not-json");
    const malformed = await channel.verifyAndParse({
      headers: { "X-Hub-Signature-256": signWhatsAppPayload(brokenJson, APP_SECRET) },
      body: brokenJson,
    });
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) {
      expect(malformed.error.kind).toBe("malformed");
    }
  });

  it("sends text and template messages with biz_opaque_callback_data", async () => {
    const fakeFetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(JSON.stringify({ messages: [{ id: "wamid.SENT_01" }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const channel = createWhatsAppChannel({
      appSecret: APP_SECRET,
      accessToken: ACCESS_TOKEN,
      phoneNumberId: PHONE_NUMBER_ID,
      graphVersion: "v22.0",
      fetch: fakeFetch,
    });

    const textResult = await channel.send({
      chatId: "6281200001001",
      text: "Kelas Python mulai hari Sabtu pukul 10:00 WIB.",
      outboxKey: OutboxKey("reply:evt_202"),
    });
    expect(textResult).toEqual({ ok: true, value: { providerMessageId: "wamid.SENT_01" } });

    const [url, init] = fakeFetch.mock.calls[0] ?? [];
    expect(url).toBe(`https://graph.facebook.com/v22.0/${PHONE_NUMBER_ID}/messages`);
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: "6281200001001",
      type: "text",
      text: { body: "Kelas Python mulai hari Sabtu pukul 10:00 WIB.", preview_url: false },
      biz_opaque_callback_data: "reply:evt_202",
    });

    fakeFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ messages: [{ id: "wamid.TPL_01" }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const tplResult = await channel.sendTemplate({
      chatId: "6281200001001",
      templateName: "retention_checkin",
      languageCode: "id",
      components: [{ type: "body", parameters: [{ type: "text", text: "Budi" }] }],
      outboxKey: OutboxKey("retention:stu_1:2026-W50"),
    });
    expect(tplResult).toEqual({ ok: true, value: { providerMessageId: "wamid.TPL_01" } });

    const [, tplInit] = fakeFetch.mock.calls[1] ?? [];
    expect(JSON.parse(String(tplInit?.body))).toMatchObject({
      type: "template",
      template: {
        name: "retention_checkin",
        language: { code: "id" },
      },
      biz_opaque_callback_data: "retention:stu_1:2026-W50",
    });
  });

  it("computes the 24-hour serviceWindow using lastInboundAt and injected clock", async () => {
    const startMs = Date.parse("2026-12-17T08:00:00Z");
    const { clock, advance } = createFakeClock(startMs);
    const inboundTime = new Date("2026-12-17T08:00:00Z");

    const channel = createWhatsAppChannel({
      appSecret: APP_SECRET,
      accessToken: ACCESS_TOKEN,
      phoneNumberId: PHONE_NUMBER_ID,
      clock,
      lastInboundAt: async (chatId) => (chatId === "6281200001001" ? inboundTime : null),
    });

    const missing = await channel.serviceWindow("6289999999");
    expect(missing).toEqual({ open: false, closesAt: null });

    advance(23 * 60 * 60 * 1000);
    const open = await channel.serviceWindow("6281200001001");
    expect(open.open).toBe(true);
    expect(open.closesAt).toEqual(new Date("2026-12-18T08:00:00Z"));

    advance(60 * 60 * 1000); // exact 24h boundary -> closed
    const closed = await channel.serviceWindow("6281200001001");
    expect(closed.open).toBe(false);
    expect(closed.closesAt).toEqual(new Date("2026-12-18T08:00:00Z"));
  });

  describe("send error classification", () => {
    const outbound = {
      chatId: "6281200001001",
      text: "Hello",
      outboxKey: OutboxKey("reply:evt_err"),
    };

    it.each([
      ["ECONNREFUSED", makeCodeError("connect ECONNREFUSED", "ECONNREFUSED", true)],
      ["ENOTFOUND", makeCodeError("getaddrinfo ENOTFOUND", "ENOTFOUND", true)],
      ["EAI_AGAIN", makeCodeError("getaddrinfo EAI_AGAIN", "EAI_AGAIN", true)],
      [
        "UND_ERR_CONNECT_TIMEOUT",
        makeCodeError("connect timeout", "UND_ERR_CONNECT_TIMEOUT", true),
      ],
      ["TLS handshake error", makeCodeError("cert expired", "CERT_HAS_EXPIRED", true)],
    ])("throws RetryableError on pre-send failure: %s", async (_label, networkError) => {
      const channel = createWhatsAppChannel({
        appSecret: APP_SECRET,
        accessToken: ACCESS_TOKEN,
        phoneNumberId: PHONE_NUMBER_ID,
        fetch: vi.fn<typeof globalThis.fetch>().mockRejectedValue(networkError),
      });

      try {
        await channel.send(outbound);
        expect.unreachable("expected RetryableError");
      } catch (error: unknown) {
        expect(isRetryableError(error)).toBe(true);
        expect(isAmbiguousSendError(error)).toBe(false);
      }
    });

    it("throws RetryableError with retryAfterMs on HTTP 429 and Meta throughput code 130429", async () => {
      const fakeFetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(
          new Response("rate limited", { status: 429, headers: { "Retry-After": "12" } }),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ error: { code: 130429, message: "Rate limit hit" } }), {
            status: 400,
            headers: { "Content-Type": "application/json" },
          }),
        );

      const channel = createWhatsAppChannel({
        appSecret: APP_SECRET,
        accessToken: ACCESS_TOKEN,
        phoneNumberId: PHONE_NUMBER_ID,
        fetch: fakeFetch,
      });

      await expect(channel.send(outbound)).rejects.toSatisfy(
        (err: unknown) => isRetryableError(err) && err.retryAfterMs === 12_000,
      );
      await expect(channel.send(outbound)).rejects.toSatisfy((err: unknown) =>
        isRetryableError(err),
      );
    });

    it.each([
      ["ECONNRESET", makeCodeError("socket hang up", "ECONNRESET", true), "connection_reset"],
      ["EPIPE", makeCodeError("broken pipe", "EPIPE", true), "connection_reset"],
      [
        "UND_ERR_BODY_TIMEOUT",
        makeCodeError("body timeout", "UND_ERR_BODY_TIMEOUT", true),
        "response_timeout",
      ],
      [
        "AbortError",
        Object.assign(new Error("aborted"), { name: "AbortError" }),
        "response_timeout",
      ],
      [
        "TimeoutError",
        Object.assign(new Error("timed out"), { name: "TimeoutError" }),
        "response_timeout",
      ],
      // Generic TLS errors can be raised while reading the response, after the write.
      ["EPROTO", makeCodeError("tls record error", "EPROTO", true), "unknown_network_error"],
      [
        "ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC",
        makeCodeError("bad record mac", "ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC", true),
        "unknown_network_error",
      ],
      // A reset anywhere in the cause chain wins over a pre-send code deeper down.
      [
        "ECONNRESET wrapping ECONNREFUSED",
        Object.assign(new Error("reset"), {
          code: "ECONNRESET",
          cause: Object.assign(new Error("refused"), { code: "ECONNREFUSED" }),
        }),
        "connection_reset",
      ],
      ["programmer error", new TypeError("Invalid URL"), "unknown_network_error"],
    ] as const)(
      "throws AmbiguousSendError on post-write failure: %s",
      async (_label, networkError, expectedReason) => {
        const channel = createWhatsAppChannel({
          appSecret: APP_SECRET,
          accessToken: ACCESS_TOKEN,
          phoneNumberId: PHONE_NUMBER_ID,
          fetch: vi.fn<typeof globalThis.fetch>().mockRejectedValue(networkError),
        });

        try {
          await channel.send(outbound);
          expect.unreachable("expected AmbiguousSendError");
        } catch (error: unknown) {
          expect(error).toBeInstanceOf(AmbiguousSendError);
          expect(isAmbiguousSendError(error)).toBe(true);
          expect(isRetryableError(error)).toBe(false);
          if (isAmbiguousSendError(error)) {
            expect(error.reason).toBe(expectedReason);
          }
        }
      },
    );

    it("throws AmbiguousSendError on HTTP 5xx and unparseable 200 responses", async () => {
      const fakeFetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(new Response("upstream error", { status: 503 }))
        .mockResolvedValueOnce(new Response("not-json", { status: 200 }));

      const channel = createWhatsAppChannel({
        appSecret: APP_SECRET,
        accessToken: ACCESS_TOKEN,
        phoneNumberId: PHONE_NUMBER_ID,
        fetch: fakeFetch,
      });

      await expect(channel.send(outbound)).rejects.toSatisfy(
        (err: unknown) =>
          isAmbiguousSendError(err) && err.reason === "http_5xx" && err.httpStatus === 503,
      );
      await expect(channel.send(outbound)).rejects.toSatisfy(
        (err: unknown) => isAmbiguousSendError(err) && err.reason === "unparseable_response",
      );
    });

    it("maps definite 4xx Meta rejections to typed ChannelSendError results", async () => {
      const fakeFetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({ error: { code: 131047, message: "Re-engagement message" } }),
            { status: 400 },
          ),
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              error: { code: 131030, message: "Recipient phone number not in allowed list" },
            }),
            { status: 400 },
          ),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ error: { code: 100, message: "Invalid parameter" } }), {
            status: 400,
          }),
        );

      const channel = createWhatsAppChannel({
        appSecret: APP_SECRET,
        accessToken: ACCESS_TOKEN,
        phoneNumberId: PHONE_NUMBER_ID,
        fetch: fakeFetch,
      });

      expect(await channel.send(outbound)).toEqual({
        ok: false,
        error: { kind: "outside_service_window" },
      });
      expect(await channel.send(outbound)).toEqual({
        ok: false,
        error: { kind: "recipient_unavailable" },
      });
      const rejected = await channel.send(outbound);
      expect(rejected.ok).toBe(false);
      if (!rejected.ok) {
        expect(rejected.error.kind).toBe("rejected");
      }
    });
  });
});
