import { readFileSync } from "node:fs";
import { isRetryableError, OutboxKey } from "@keel/core";
import { describe, expect, it, vi } from "vitest";
import {
  createTelegramChannel,
  isAmbiguousSendError,
  signTelegramCallbackData,
  verifyTelegramCallbackData,
} from "../src/index.js";

const BOT_TOKEN = "123456789:test-bot-secret-token";
const SECRET_TOKEN = "tg-webhook-secret-token";
/** The callback fixture's `data` is signed with this secret. */
const CALLBACK_SECRET = "tg-callback-signing-secret-for-tests-0001";

const messageFixtureBytes = readFileSync(
  new URL("./fixtures/telegram-message.json", import.meta.url),
);
const callbackFixtureBytes = readFileSync(
  new URL("./fixtures/telegram-callback-query.json", import.meta.url),
);

describe("Telegram Bot API channel", () => {
  it("verifies X-Telegram-Bot-Api-Secret-Token and rejects invalid/missing headers", async () => {
    const channel = createTelegramChannel({
      botToken: BOT_TOKEN,
      secretToken: SECRET_TOKEN,
      callbackSecret: CALLBACK_SECRET,
    });

    const okResult = await channel.verifyAndParse({
      headers: { "X-Telegram-Bot-Api-Secret-Token": SECRET_TOKEN },
      body: messageFixtureBytes,
    });
    expect(okResult.ok).toBe(true);

    const wrongHeader = await channel.verifyAndParse({
      headers: { "X-Telegram-Bot-Api-Secret-Token": "wrong-secret" },
      body: messageFixtureBytes,
    });
    expect(wrongHeader).toEqual({ ok: false, error: { kind: "bad_signature" } });

    const missingHeader = await channel.verifyAndParse({
      headers: {},
      body: messageFixtureBytes,
    });
    expect(missingHeader).toEqual({ ok: false, error: { kind: "bad_signature" } });
  });

  it("scopes eventKey by chat_id so identical message_ids across chats never collide", async () => {
    const channel = createTelegramChannel({
      botToken: BOT_TOKEN,
      secretToken: SECRET_TOKEN,
      callbackSecret: CALLBACK_SECRET,
    });

    const first = await channel.verifyAndParse({
      headers: { "x-telegram-bot-api-secret-token": SECRET_TOKEN },
      body: messageFixtureBytes,
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const secondBody = Buffer.from(
      JSON.stringify({
        update_id: 900105,
        message: {
          message_id: 42,
          from: { id: 888000111 },
          chat: { id: 888000111, type: "private" },
          date: 1765945410,
          text: "Halo juga!",
        },
      }),
    );
    const second = await channel.verifyAndParse({
      headers: { "x-telegram-bot-api-secret-token": SECRET_TOKEN },
      body: secondBody,
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    const event1 = first.value[0];
    const event2 = second.value[0];
    expect(event1?.type).toBe("message");
    expect(event2?.type).toBe("message");
    if (event1?.type === "message" && event2?.type === "message") {
      expect(event1.accountId).toBe("123456789");
      expect(event1.eventKey).toBe("778899001:42");
      expect(event2.eventKey).toBe("888000111:42");
      expect(event1.eventKey).not.toBe(event2.eventKey);
    }
  });

  it("parses callback_query approval button fixture with cb-<id> eventKey", async () => {
    const fixedNow = new Date("2026-12-17T09:00:00Z");
    const channel = createTelegramChannel({
      botToken: BOT_TOKEN,
      secretToken: SECRET_TOKEN,
      callbackSecret: CALLBACK_SECRET,
      clock: { now: () => fixedNow },
    });

    const result = await channel.verifyAndParse({
      headers: { "X-Telegram-Bot-Api-Secret-Token": SECRET_TOKEN },
      body: callbackFixtureBytes,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.value).toEqual([
      {
        type: "message",
        channel: "telegram",
        accountId: "123456789",
        chatId: "55001122",
        eventKey: "55001122:cb-4382bfdwdsb323b2d9",
        providerMessageId: "cb-4382bfdwdsb323b2d9",
        senderId: "55001122",
        text: "pa:act_01:approve",
        receivedAt: fixedNow,
      },
    ]);
  });

  it("sends text via sendMessage and classifies pre-send, ambiguous, and rejected errors", async () => {
    const fakeFetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, result: { message_id: 501 } }), { status: 200 }),
      )
      .mockRejectedValueOnce(
        new TypeError("fetch failed", {
          cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: false,
            error_code: 429,
            description: "Too Many Requests: retry after 7",
            parameters: { retry_after: 7 },
          }),
          { status: 429 },
        ),
      )
      .mockResolvedValueOnce(new Response("bad gateway", { status: 502 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: false,
            error_code: 403,
            description: "Forbidden: bot was blocked by the user",
          }),
          { status: 403 },
        ),
      );

    const channel = createTelegramChannel({
      botToken: BOT_TOKEN,
      secretToken: SECRET_TOKEN,
      callbackSecret: CALLBACK_SECRET,
      fetch: fakeFetch,
    });

    const msg = {
      chatId: "778899001",
      text: "Kelas weekend tersedia hari Sabtu.",
      outboxKey: OutboxKey("reply:evt_tg_1"),
    };

    expect(await channel.send(msg)).toEqual({ ok: true, value: { providerMessageId: "501" } });
    await expect(channel.send(msg)).rejects.toSatisfy((err: unknown) => isRetryableError(err));
    await expect(channel.send(msg)).rejects.toSatisfy(
      (err: unknown) => isRetryableError(err) && err.retryAfterMs === 7_000,
    );
    await expect(channel.send(msg)).rejects.toSatisfy(
      (err: unknown) => isAmbiguousSendError(err) && err.reason === "http_5xx",
    );
    expect(await channel.send(msg)).toEqual({
      ok: false,
      error: { kind: "recipient_unavailable" },
    });
  });

  it("sends approval requests with inline keyboards and enforces the 64-byte callback_data limit", async () => {
    const fakeFetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        new Response(JSON.stringify({ ok: true, result: { message_id: 777 } }), { status: 200 }),
      );

    const channel = createTelegramChannel({
      botToken: BOT_TOKEN,
      secretToken: SECRET_TOKEN,
      callbackSecret: CALLBACK_SECRET,
      fetch: fakeFetch,
    });

    const result = await channel.sendApprovalRequest(
      "55001122",
      "Approve retention check-in for student #42?",
      [
        { label: "Approve", callbackData: "pa:42:approve" },
        { label: "Reject", callbackData: "pa:42:reject" },
      ],
    );

    expect(result).toEqual({ ok: true, value: { providerMessageId: "777" } });
    const [, init] = fakeFetch.mock.calls[0] ?? [];
    const body = JSON.parse(String(init?.body)) as {
      reply_markup: { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
    };
    const buttons = body.reply_markup.inline_keyboard[0] ?? [];
    expect(buttons).toHaveLength(2);
    for (const button of buttons) {
      expect(Buffer.byteLength(button.callback_data, "utf8")).toBeLessThanOrEqual(64);
    }
    expect(verifyTelegramCallbackData(buttons[0]?.callback_data ?? "", CALLBACK_SECRET)).toBe(
      "pa:42:approve",
    );
    expect(
      verifyTelegramCallbackData(`${buttons[0]?.callback_data ?? ""}x`, CALLBACK_SECRET),
    ).toBeNull();
    // The webhook secret token is not the signing key.
    expect(verifyTelegramCallbackData(buttons[0]?.callback_data ?? "", SECRET_TOKEN)).toBeNull();

    // Direct helper round-trip
    const signed = signTelegramCallbackData("pa:99:ok", CALLBACK_SECRET);
    expect(verifyTelegramCallbackData(signed, CALLBACK_SECRET)).toBe("pa:99:ok");
    expect(verifyTelegramCallbackData(signed, "other-secret")).toBeNull();

    // 52 bytes is the largest payload that still fits once signed.
    expect(Buffer.byteLength(signTelegramCallbackData("a".repeat(52), CALLBACK_SECRET))).toBe(64);
    expect(() => signTelegramCallbackData("a".repeat(53), CALLBACK_SECRET)).toThrow(/64 bytes/);
    // Multi-byte characters count in bytes, not characters.
    expect(() => signTelegramCallbackData("é".repeat(27), CALLBACK_SECRET)).toThrow(/64 bytes/);

    // Exceeds 64 bytes once signed -> rejected without hitting network
    const tooLong = await channel.sendApprovalRequest("55001122", "Too long", [
      { label: "Click", callbackData: "a".repeat(53) },
    ]);
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) {
      expect(tooLong.error.kind).toBe("rejected");
    }
    expect(fakeFetch).toHaveBeenCalledTimes(1);
  });

  it("runs startLongPolling with offset persistence and clean shutdown", async () => {
    const savedOffsets: number[] = [];
    const receivedEventKeys: string[] = [];
    let pollCount = 0;

    const fakeFetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_url, init) => {
      pollCount += 1;
      const body = JSON.parse(String(init?.body)) as { offset?: number };

      if (pollCount === 1) {
        expect(body.offset).toBe(100);
        return new Response(
          JSON.stringify({
            ok: true,
            result: [
              JSON.parse(messageFixtureBytes.toString("utf8")),
              JSON.parse(callbackFixtureBytes.toString("utf8")),
            ],
          }),
          { status: 200 },
        );
      }

      // Second poll waits until aborted by stop().
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        });
      });
    });

    const channel = createTelegramChannel({
      botToken: BOT_TOKEN,
      secretToken: SECRET_TOKEN,
      callbackSecret: CALLBACK_SECRET,
      fetch: fakeFetch,
    });

    let resolveDone: (() => void) | undefined;
    const allHandled = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const handle = channel.startLongPolling(
      async (events) => {
        for (const event of events) {
          if (event.type === "message") {
            receivedEventKeys.push(event.eventKey);
          }
        }
        if (receivedEventKeys.length === 2) {
          resolveDone?.();
        }
      },
      {
        getOffset: async () => 100,
        setOffset: async (nextOffset) => {
          savedOffsets.push(nextOffset);
        },
        pollTimeoutSeconds: 1,
        retryDelayMs: 10,
      },
    );

    await allHandled;
    await handle.stop();

    expect(handle.running).toBe(false);
    expect(receivedEventKeys).toEqual(["778899001:42", "55001122:cb-4382bfdwdsb323b2d9"]);
    expect(savedOffsets).toEqual([900102, 900103]);
  });

  it("drops callback presses whose data is unsigned, tampered or signed with another key", async () => {
    const channel = createTelegramChannel({
      botToken: BOT_TOKEN,
      secretToken: SECRET_TOKEN,
      callbackSecret: CALLBACK_SECRET,
    });
    const pressWith = (data: string | undefined) =>
      channel.parseUpdate({
        update_id: 1,
        callback_query: {
          id: "777001",
          from: { id: 55001122 },
          message: { message_id: 9, chat: { id: 55001122 } },
          ...(data === undefined ? {} : { data }),
        },
      });

    const valid = signTelegramCallbackData("pa:act_09:approve", CALLBACK_SECRET);
    const parsed = pressWith(valid);
    expect(parsed.ok && parsed.value[0]?.type === "message" && parsed.value[0].text).toBe(
      "pa:act_09:approve",
    );

    const forgedPayload = valid.replace("approve", "reject_");
    for (const data of [
      "pa:act_09:approve",
      forgedPayload,
      `${valid.slice(0, -1)}A`,
      signTelegramCallbackData("pa:act_09:approve", SECRET_TOKEN),
      "",
      undefined,
    ]) {
      expect(pressWith(data)).toEqual({ ok: true, value: [] });
    }
  });

  it("refuses unsafe secret configuration at construction", () => {
    const base = {
      botToken: BOT_TOKEN,
      secretToken: SECRET_TOKEN,
      callbackSecret: CALLBACK_SECRET,
    };
    expect(() => createTelegramChannel(base)).not.toThrow();
    expect(() => createTelegramChannel({ ...base, botToken: "" })).toThrow(/botToken/);
    expect(() => createTelegramChannel({ ...base, secretToken: "" })).toThrow(/secretToken/);
    expect(() => createTelegramChannel({ ...base, secretToken: "has spaces!" })).toThrow(
      /secretToken/,
    );
    expect(() => createTelegramChannel({ ...base, callbackSecret: "short" })).toThrow(
      /at least 32/,
    );
    const shared = "x".repeat(40);
    expect(() =>
      createTelegramChannel({ ...base, secretToken: shared, callbackSecret: shared }),
    ).toThrow(/differ/);
  });

  it("honours retry_after from a 429 body over the header, and the header when the body is not JSON", async () => {
    const fakeFetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 3 } }),
          { status: 429, headers: { "retry-after": "60" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response("Too Many Requests", { status: 429, headers: { "retry-after": "5" } }),
      )
      .mockResolvedValueOnce(new Response("not json", { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 }),
      )
      .mockRejectedValueOnce(
        new TypeError("fetch failed", {
          cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: false,
            error_code: 400,
            description: "Bad Request: chat not found",
          }),
          { status: 400 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: false,
            error_code: 400,
            description: "Bad Request: message is too long",
          }),
          { status: 400 },
        ),
      );
    const channel = createTelegramChannel({
      botToken: BOT_TOKEN,
      secretToken: SECRET_TOKEN,
      callbackSecret: CALLBACK_SECRET,
      fetch: fakeFetch,
    });
    const msg = { chatId: "1", text: "hi", outboxKey: OutboxKey("reply:evt_tg_2") };

    await expect(channel.send(msg)).rejects.toSatisfy(
      (e: unknown) => isRetryableError(e) && e.retryAfterMs === 3_000,
    );
    await expect(channel.send(msg)).rejects.toSatisfy(
      (e: unknown) => isRetryableError(e) && e.retryAfterMs === 5_000,
    );
    await expect(channel.send(msg)).rejects.toSatisfy(
      (e: unknown) => isAmbiguousSendError(e) && e.reason === "unparseable_response",
    );
    await expect(channel.send(msg)).rejects.toSatisfy(
      (e: unknown) => isAmbiguousSendError(e) && e.reason === "unparseable_response",
    );
    await expect(channel.send(msg)).rejects.toSatisfy(
      (e: unknown) => isAmbiguousSendError(e) && e.reason === "connection_reset",
    );
    expect(await channel.send(msg)).toEqual({
      ok: false,
      error: { kind: "recipient_unavailable" },
    });
    expect(await channel.send(msg)).toEqual({
      ok: false,
      error: { kind: "rejected", detail: "Telegram error 400: Bad Request: message is too long" },
    });
  });

  it("reports long polling setup failures through onError instead of rejecting", async () => {
    const errors: unknown[] = [];
    let offsetCalls = 0;
    const fakeFetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url, init) => {
      if (String(url).endsWith("/deleteWebhook")) {
        return new Response(
          JSON.stringify({ ok: false, error_code: 401, description: "Unauthorized" }),
          {
            status: 401,
          },
        );
      }
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        });
      });
    });
    const channel = createTelegramChannel({
      botToken: BOT_TOKEN,
      secretToken: SECRET_TOKEN,
      callbackSecret: CALLBACK_SECRET,
      fetch: fakeFetch,
    });

    const firstErrors = new Promise<void>((resolve) => {
      const handle = channel.startLongPolling(async () => {}, {
        deleteWebhookOnStart: true,
        getOffset: async () => {
          offsetCalls += 1;
          throw new Error("db down");
        },
        retryDelayMs: 1,
        onError: (error) => {
          errors.push(error);
          if (errors.length === 2) {
            void handle.stop().then(resolve);
          }
        },
      });
    });
    await firstErrors;

    expect(String(errors[0])).toMatch(/deleteWebhook failed: rejected/);
    expect(String(errors[1])).toMatch(/deleteWebhook failed/);
    expect(offsetCalls).toBe(0);
  });

  it("reports an always-open serviceWindow", async () => {
    const channel = createTelegramChannel({
      botToken: BOT_TOKEN,
      secretToken: SECRET_TOKEN,
      callbackSecret: CALLBACK_SECRET,
    });
    expect(await channel.serviceWindow("778899001")).toEqual({ open: true, closesAt: null });
  });
});
