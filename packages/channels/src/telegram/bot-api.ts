import { createHmac } from "node:crypto";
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
  ok,
  ProviderMessageId,
  type RawInbound,
  type Result,
  RetryableError,
  systemClock,
} from "@keel/core";
import { z } from "zod";
import { AmbiguousSendError, classifySendNetworkError } from "../errors.js";
import {
  createTimeoutSignal,
  getHeader,
  parseRetryAfterMs,
  parseUtf8Json,
  timingSafeEqualString,
} from "../http.js";

const DEFAULT_BASE_URL = "https://api.telegram.org";
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_POLL_TIMEOUT_SECONDS = 30;
const DEFAULT_POLL_RETRY_DELAY_MS = 1_000;
export const TELEGRAM_MAX_CALLBACK_DATA_BYTES = 64;
/** Minimum length of the inline keyboard signing secret. */
const MIN_CALLBACK_SECRET_LENGTH = 32;
/** Telegram accepts 1-256 characters of A-Z, a-z, 0-9, `_` and `-` for `secret_token`. */
const TELEGRAM_SECRET_TOKEN_RE = /^[A-Za-z0-9_-]{1,256}$/;
/** Domain separation so the callback tag can never be confused with another HMAC use. */
const CALLBACK_MAC_CONTEXT = "keel:telegram:callback:v1\0";
const CALLBACK_TAG_BYTES = 8;

const RECIPIENT_UNAVAILABLE_RE =
  /chat not found|user is deactivated|bot was blocked|bot can't initiate|forbidden/i;

const telegramUserSchema = z.object({
  id: z.number().int(),
  is_bot: z.boolean().optional(),
  first_name: z.string().optional(),
  username: z.string().optional(),
});

const telegramChatSchema = z.object({
  id: z.number().int(),
  type: z.string().optional(),
});

const telegramMessageSchema = z.object({
  message_id: z.number().int(),
  date: z.number().int(),
  chat: telegramChatSchema,
  from: telegramUserSchema.optional(),
  text: z.string().optional(),
  caption: z.string().optional(),
});

const telegramCallbackQuerySchema = z.object({
  id: z.string().min(1),
  from: telegramUserSchema,
  message: z
    .object({
      message_id: z.number().int(),
      date: z.number().int().optional(),
      chat: telegramChatSchema,
    })
    .optional(),
  data: z.string().optional(),
});

const telegramUpdateSchema = z.object({
  update_id: z.number().int(),
  message: telegramMessageSchema.optional(),
  callback_query: telegramCallbackQuerySchema.optional(),
});

const telegramErrorEnvelopeSchema = z.object({
  ok: z.literal(false),
  error_code: z.number().int().optional(),
  description: z.string().optional(),
  parameters: z
    .object({
      retry_after: z.number().optional(),
    })
    .optional(),
});

const telegramSendSuccessSchema = z.object({
  ok: z.literal(true),
  result: z.object({
    message_id: z.number().int(),
  }),
});

const telegramBoolSuccessSchema = z.object({
  ok: z.literal(true),
  result: z.literal(true),
});

const telegramGetUpdatesSuccessSchema = z.object({
  ok: z.literal(true),
  result: z.array(telegramUpdateSchema),
});

export interface TelegramApprovalAction {
  /** Button caption displayed to staff. */
  label: string;
  /**
   * Callback payload, for example `approve:pa_123`. It is always signed, so it must fit in
   * 52 UTF-8 bytes (64 minus the `.` separator and the 11-character tag).
   */
  callbackData: string;
}

export interface TelegramLongPollingOptions {
  /** Loads the persisted next update offset on startup. */
  getOffset?: () => Promise<number | undefined>;
  /** Persists the next update offset after a batch is handled. */
  setOffset?: (nextOffset: number) => Promise<void>;
  /** Long-polling timeout sent to Telegram `getUpdates` in seconds. Defaults to 30. */
  pollTimeoutSeconds?: number;
  /** Delay in ms before retrying after a polling error. Defaults to 1_000. */
  retryDelayMs?: number;
  /** Calls `deleteWebhook` before starting long polling (Telegram rejects `getUpdates` while a webhook is set). */
  deleteWebhookOnStart?: boolean;
  /** Called whenever a poll request or handler throws. */
  onError?: (error: unknown) => void;
  /** Optional external abort signal to stop polling. */
  signal?: AbortSignal;
}

export interface TelegramPollingHandle {
  readonly running: boolean;
  stop(): Promise<void>;
}

export interface TelegramChannelDeps {
  botToken: string;
  /** Expected value of the `X-Telegram-Bot-Api-Secret-Token` webhook header. */
  secretToken: string;
  /** Optional base URL override (defaults to "https://api.telegram.org"). */
  baseUrl?: string;
  /** Optional account ID override (defaults to the numeric bot ID prefix in `botToken`). */
  accountId?: string;
  /**
   * Secret used to sign and verify inline keyboard callback data (at least 32 characters). It must
   * differ from `secretToken`, which Telegram and the ingress see in every webhook request.
   */
  callbackSecret: string;
  /** HTTP fetch implementation (defaults to globalThis.fetch). */
  fetch?: typeof globalThis.fetch;
  /** Clock for callback_query receipt times and Retry-After parsing (defaults to systemClock). */
  clock?: Clock;
  /** Response timeout in ms for outbound HTTP calls (defaults to 10_000). */
  timeoutMs?: number;
}

export interface TelegramChannel extends ChannelPort {
  readonly kind: "telegram";
  parseUpdate(update: unknown): Result<InboundEvent[], ChannelVerifyError>;
  /** Sends a message with one row of inline buttons whose callback data is always signed. */
  sendApprovalRequest(
    chatId: string,
    text: string,
    actions: readonly TelegramApprovalAction[],
  ): Promise<Result<{ providerMessageId: ProviderMessageId }, ChannelSendError>>;
  answerCallbackQuery(
    callbackQueryId: string,
    options?: { text?: string; showAlert?: boolean },
  ): Promise<Result<void, ChannelSendError>>;
  deleteWebhook(options?: {
    dropPendingUpdates?: boolean;
  }): Promise<Result<void, ChannelSendError>>;
  setWebhook(url: string): Promise<Result<void, ChannelSendError>>;
  startLongPolling(
    handler: (events: InboundEvent[]) => Promise<void>,
    options?: TelegramLongPollingOptions,
  ): TelegramPollingHandle;
}

function callbackTag(payload: string, secret: string): string {
  return createHmac("sha256", secret)
    .update(CALLBACK_MAC_CONTEXT, "utf8")
    .update(payload, "utf8")
    .digest()
    .subarray(0, CALLBACK_TAG_BYTES)
    .toString("base64url");
}

/**
 * Signs a Telegram `callback_data` payload with a truncated HMAC-SHA256 tag (8 bytes, 11 base64url
 * characters) so `<payload>.<tag>` fits inside Telegram's 64-byte limit. Throws when the signed
 * value would not fit.
 */
export function signTelegramCallbackData(payload: string, secret: string): string {
  if (secret.length === 0) {
    throw new Error("Telegram callback secret must be non-empty");
  }
  if (payload.length === 0) {
    throw new Error("Telegram callback payload must be non-empty");
  }
  const signed = `${payload}.${callbackTag(payload, secret)}`;
  if (Buffer.byteLength(signed, "utf8") > TELEGRAM_MAX_CALLBACK_DATA_BYTES) {
    throw new Error(
      `Signed Telegram callback_data exceeds ${TELEGRAM_MAX_CALLBACK_DATA_BYTES} bytes`,
    );
  }
  return signed;
}

/**
 * Verifies a callback_data value produced by `signTelegramCallbackData`.
 * Returns the original payload on success, or `null` if tampered or malformed.
 */
export function verifyTelegramCallbackData(signed: string, secret: string): string | null {
  if (secret.length === 0 || Buffer.byteLength(signed, "utf8") > TELEGRAM_MAX_CALLBACK_DATA_BYTES) {
    return null;
  }
  const dotIndex = signed.lastIndexOf(".");
  if (dotIndex <= 0 || dotIndex === signed.length - 1) {
    return null;
  }
  const payload = signed.slice(0, dotIndex);
  const providedTag = signed.slice(dotIndex + 1);
  return timingSafeEqualString(providedTag, callbackTag(payload, secret)) ? payload : null;
}

/** Verifies Telegram's `X-Telegram-Bot-Api-Secret-Token` header in constant time. */
export function verifyTelegramSecretToken(
  headerValue: string | undefined,
  expectedToken: string,
): boolean {
  if (!headerValue || expectedToken.length === 0) {
    return false;
  }
  return timingSafeEqualString(headerValue, expectedToken);
}

function deriveBotAccountId(botToken: string): string {
  const colon = botToken.indexOf(":");
  if (colon > 0) {
    return botToken.slice(0, colon);
  }
  return "telegram-bot";
}

function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

const TELEGRAM_CAPABILITIES: ChannelCapabilities = {
  correlationKey: false,
  deliveryReceipts: false,
  serviceWindow: false,
  templates: false,
};

function assertTelegramSecrets(deps: TelegramChannelDeps): void {
  if (deps.botToken.length === 0) {
    throw new Error("Telegram botToken must be non-empty");
  }
  if (!TELEGRAM_SECRET_TOKEN_RE.test(deps.secretToken)) {
    throw new Error("Telegram secretToken must be 1-256 characters of A-Z, a-z, 0-9, _ or -");
  }
  if (deps.callbackSecret.length < MIN_CALLBACK_SECRET_LENGTH) {
    throw new Error(
      `Telegram callbackSecret must be at least ${MIN_CALLBACK_SECRET_LENGTH} characters`,
    );
  }
  if (deps.callbackSecret === deps.secretToken) {
    throw new Error("Telegram callbackSecret must differ from the webhook secretToken");
  }
}

export function createTelegramChannel(deps: TelegramChannelDeps): TelegramChannel {
  assertTelegramSecrets(deps);
  const baseUrl = (deps.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const accountId = deps.accountId ?? deriveBotAccountId(deps.botToken);
  const callbackSecret = deps.callbackSecret;
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const clock = deps.clock ?? systemClock;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  function methodUrl(method: string): string {
    return `${baseUrl}/bot${deps.botToken}/${method}`;
  }

  function classifyErrorEnvelope(
    httpStatus: number,
    rawBody: unknown,
    retryAfterHeader: string | null,
  ): Result<never, ChannelSendError> {
    const parsedError = telegramErrorEnvelopeSchema.safeParse(rawBody);
    const errorCode = parsedError.success
      ? (parsedError.data.error_code ?? httpStatus)
      : httpStatus;
    const description = parsedError.success
      ? (parsedError.data.description ?? "rejected")
      : `HTTP ${httpStatus}`;
    const bodyRetryAfterSec = parsedError.success
      ? parsedError.data.parameters?.retry_after
      : undefined;

    if (httpStatus === 429 || errorCode === 429) {
      const retryAfterMs =
        bodyRetryAfterSec !== undefined && Number.isFinite(bodyRetryAfterSec)
          ? Math.max(0, Math.round(bodyRetryAfterSec * 1000))
          : parseRetryAfterMs(retryAfterHeader, clock.now().getTime());
      throw new RetryableError(`Telegram rate limit (429): ${description}`, { retryAfterMs });
    }

    if (httpStatus >= 500 || errorCode >= 500) {
      throw new AmbiguousSendError(`Telegram server error (${errorCode}): ${description}`, {
        reason: "http_5xx",
        httpStatus,
      });
    }

    if (errorCode === 403 || RECIPIENT_UNAVAILABLE_RE.test(description)) {
      return err({ kind: "recipient_unavailable" });
    }

    return err({ kind: "rejected", detail: `Telegram error ${errorCode}: ${description}` });
  }

  /**
   * Posts one Bot API method and classifies the outcome (RND 6.2 step 2d): a network failure is
   * classified by `classifySendNetworkError`, 429 is retryable (honouring `retry_after`), 5xx and
   * unparseable 2xx bodies are ambiguous, other 4xx are definite rejections.
   */
  async function callMethod<T>(
    method: string,
    payload: Record<string, unknown>,
    successSchema: z.ZodType<T>,
  ): Promise<Result<T, ChannelSendError>> {
    let response: Response;
    try {
      response = await fetchImpl(methodUrl(method), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: createTimeoutSignal(timeoutMs),
      });
    } catch (error: unknown) {
      throw classifySendNetworkError(error);
    }

    if (response.status >= 500) {
      throw new AmbiguousSendError(`Telegram ${method} returned HTTP ${response.status}`, {
        reason: "http_5xx",
        httpStatus: response.status,
      });
    }

    let rawBody: unknown;
    try {
      rawBody = (await response.json()) as unknown;
    } catch (error: unknown) {
      if (response.status === 429) {
        const retryAfterMs = parseRetryAfterMs(
          response.headers.get("retry-after"),
          clock.now().getTime(),
        );
        throw new RetryableError("Telegram rate limit (HTTP 429)", { retryAfterMs, cause: error });
      }
      if (response.status === 403) {
        return err({ kind: "recipient_unavailable" });
      }
      if (response.status >= 400) {
        return err({ kind: "rejected", detail: `Telegram HTTP ${response.status} rejection` });
      }
      throw new AmbiguousSendError(`Telegram ${method} returned unparseable JSON`, {
        reason: "unparseable_response",
        httpStatus: response.status,
        cause: error,
      });
    }

    if (
      response.status >= 400 ||
      (typeof rawBody === "object" &&
        rawBody !== null &&
        "ok" in rawBody &&
        (rawBody as { ok?: unknown }).ok === false)
    ) {
      return classifyErrorEnvelope(response.status, rawBody, response.headers.get("retry-after"));
    }

    const parsed = successSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new AmbiguousSendError(`Telegram ${method} returned an unexpected response`, {
        reason: "unparseable_response",
        httpStatus: response.status,
      });
    }
    return ok(parsed.data);
  }

  async function callSendMethod(
    method: string,
    payload: Record<string, unknown>,
  ): Promise<Result<{ providerMessageId: ProviderMessageId }, ChannelSendError>> {
    const result = await callMethod(method, payload, telegramSendSuccessSchema);
    return result.ok
      ? ok({ providerMessageId: ProviderMessageId(String(result.value.result.message_id)) })
      : result;
  }

  async function callBoolMethod(
    method: string,
    payload: Record<string, unknown>,
  ): Promise<Result<void, ChannelSendError>> {
    const result = await callMethod(method, payload, telegramBoolSuccessSchema);
    return result.ok ? ok() : result;
  }

  function parseUpdate(update: unknown): Result<InboundEvent[], ChannelVerifyError> {
    const parsed = telegramUpdateSchema.safeParse(update);
    if (!parsed.success) {
      return err({
        kind: "malformed",
        detail: parsed.error.issues
          .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
          .join("; "),
      });
    }

    const events: InboundEvent[] = [];
    const data = parsed.data;

    if (data.message) {
      const text = data.message.text ?? data.message.caption;
      if (text !== undefined) {
        const chatId = String(data.message.chat.id);
        const messageId = String(data.message.message_id);
        const senderId = String(data.message.from?.id ?? data.message.chat.id);
        const inbound: InboundMessage = {
          type: "message",
          channel: "telegram",
          accountId,
          chatId,
          eventKey: eventKey({ chatId, messageId }),
          providerMessageId: ProviderMessageId(messageId),
          senderId,
          text,
          receivedAt: new Date(data.message.date * 1000),
        };
        events.push(inbound);
      }
    }

    if (data.callback_query) {
      const cq = data.callback_query;
      if (cq.id.includes(":")) {
        return err({
          kind: "malformed",
          detail: "Telegram callback_query.id must not contain ':'",
        });
      }
      // Callback data is attacker-controlled (any client can send arbitrary data for a button),
      // so only payloads carrying our tag become events. Unsigned or forged presses are dropped.
      const payload =
        cq.data === undefined ? null : verifyTelegramCallbackData(cq.data, callbackSecret);
      if (payload === null) {
        return ok(events);
      }
      const chatId = String(cq.message?.chat.id ?? cq.from.id);
      const messageId = `cb-${cq.id}`;
      const inbound: InboundMessage = {
        type: "message",
        channel: "telegram",
        accountId,
        chatId,
        eventKey: eventKey({ chatId, messageId }),
        providerMessageId: ProviderMessageId(messageId),
        senderId: String(cq.from.id),
        text: payload,
        receivedAt: clock.now(),
      };
      events.push(inbound);
    }

    return ok(events);
  }

  return {
    kind: "telegram",
    capabilities: TELEGRAM_CAPABILITIES,
    parseUpdate,

    async verifyAndParse(raw: RawInbound): Promise<Result<InboundEvent[], ChannelVerifyError>> {
      const headerToken = getHeader(raw.headers, "x-telegram-bot-api-secret-token");
      if (!verifyTelegramSecretToken(headerToken, deps.secretToken)) {
        return err({ kind: "bad_signature" });
      }

      const decoded = parseUtf8Json(raw.body);
      if (!decoded.ok) {
        return err({ kind: "malformed", detail: decoded.detail });
      }

      return parseUpdate(decoded.value);
    },

    async send(
      message: OutboundText,
    ): Promise<Result<{ providerMessageId: ProviderMessageId }, ChannelSendError>> {
      return callSendMethod("sendMessage", {
        chat_id: message.chatId,
        text: message.text,
      });
    },

    async sendApprovalRequest(
      chatId: string,
      text: string,
      actions: readonly TelegramApprovalAction[],
    ): Promise<Result<{ providerMessageId: ProviderMessageId }, ChannelSendError>> {
      if (actions.length === 0) {
        return err({
          kind: "rejected",
          detail: "Approval request must include at least one action",
        });
      }

      const buttons: Array<{ text: string; callback_data: string }> = [];
      for (const action of actions) {
        if (action.label.trim().length === 0) {
          return err({ kind: "rejected", detail: "Approval action label must be non-empty" });
        }
        if (action.callbackData.length === 0) {
          return err({
            kind: "rejected",
            detail: "Approval action callbackData must be non-empty",
          });
        }
        let callbackData: string;
        try {
          callbackData = signTelegramCallbackData(action.callbackData, callbackSecret);
        } catch (error: unknown) {
          return err({
            kind: "rejected",
            detail: error instanceof Error ? error.message : "Signed callback_data is too long",
          });
        }
        buttons.push({ text: action.label, callback_data: callbackData });
      }

      return callSendMethod("sendMessage", {
        chat_id: chatId,
        text,
        reply_markup: {
          inline_keyboard: [buttons],
        },
      });
    },

    async answerCallbackQuery(
      callbackQueryId: string,
      options?: { text?: string; showAlert?: boolean },
    ): Promise<Result<void, ChannelSendError>> {
      return callBoolMethod("answerCallbackQuery", {
        callback_query_id: callbackQueryId,
        ...(options?.text !== undefined ? { text: options.text } : {}),
        ...(options?.showAlert !== undefined ? { show_alert: options.showAlert } : {}),
      });
    },

    async deleteWebhook(options?: {
      dropPendingUpdates?: boolean;
    }): Promise<Result<void, ChannelSendError>> {
      return callBoolMethod("deleteWebhook", {
        ...(options?.dropPendingUpdates !== undefined
          ? { drop_pending_updates: options.dropPendingUpdates }
          : {}),
      });
    },

    async setWebhook(url: string): Promise<Result<void, ChannelSendError>> {
      return callBoolMethod("setWebhook", {
        url,
        secret_token: deps.secretToken,
        allowed_updates: ["message", "callback_query"],
      });
    },

    startLongPolling(
      handler: (events: InboundEvent[]) => Promise<void>,
      options?: TelegramLongPollingOptions,
    ): TelegramPollingHandle {
      const controller = new AbortController();
      const pollTimeoutSeconds = options?.pollTimeoutSeconds ?? DEFAULT_POLL_TIMEOUT_SECONDS;
      const retryDelayMs = options?.retryDelayMs ?? DEFAULT_POLL_RETRY_DELAY_MS;
      let isRunning = true;

      const onExternalAbort = () => controller.abort();
      if (options?.signal) {
        if (options.signal.aborted) {
          controller.abort();
        } else {
          options.signal.addEventListener("abort", onExternalAbort, { once: true });
        }
      }

      const loopPromise = (async () => {
        try {
          // Setup failures must not become unhandled rejections: report them and retry.
          let offset: number | undefined;
          let ready = false;
          while (!ready && !controller.signal.aborted) {
            try {
              if (options?.deleteWebhookOnStart) {
                const deleted = await callBoolMethod("deleteWebhook", {});
                if (!deleted.ok) {
                  throw new Error(`Telegram deleteWebhook failed: ${deleted.error.kind}`);
                }
              }
              offset = options?.getOffset ? await options.getOffset() : undefined;
              ready = true;
            } catch (error: unknown) {
              if (controller.signal.aborted) {
                break;
              }
              options?.onError?.(error);
              await sleepWithSignal(retryDelayMs, controller.signal);
            }
          }

          while (!controller.signal.aborted) {
            try {
              const response = await fetchImpl(methodUrl("getUpdates"), {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  ...(offset !== undefined ? { offset } : {}),
                  timeout: pollTimeoutSeconds,
                  allowed_updates: ["message", "callback_query"],
                }),
                signal: createTimeoutSignal((pollTimeoutSeconds + 10) * 1000, controller.signal),
              });

              if (controller.signal.aborted) {
                break;
              }

              const rawBody = (await response.json()) as unknown;
              const parsed = telegramGetUpdatesSuccessSchema.safeParse(rawBody);
              if (!response.ok || !parsed.success) {
                throw new Error(`Telegram getUpdates failed with HTTP ${response.status}`);
              }

              for (const update of parsed.data.result) {
                if (controller.signal.aborted) {
                  break;
                }
                const parsedEvents = parseUpdate(update);
                if (parsedEvents.ok && parsedEvents.value.length > 0) {
                  await handler(parsedEvents.value);
                }
                offset = update.update_id + 1;
                if (options?.setOffset) {
                  await options.setOffset(offset);
                }
              }
            } catch (error: unknown) {
              if (controller.signal.aborted) {
                break;
              }
              options?.onError?.(error);
              await sleepWithSignal(retryDelayMs, controller.signal);
            }
          }
        } finally {
          isRunning = false;
          options?.signal?.removeEventListener("abort", onExternalAbort);
        }
      })();

      return {
        get running(): boolean {
          return isRunning;
        },
        async stop(): Promise<void> {
          controller.abort();
          await loopPromise;
        },
      };
    },

    async serviceWindow(_chatId: string): Promise<{ open: boolean; closesAt: Date | null }> {
      return { open: true, closesAt: null };
    },
  };
}
