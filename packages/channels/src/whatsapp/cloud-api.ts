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
  type InboundStatus,
  type OutboundText,
  OutboxKey,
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
  timingSafeEqualHex,
  timingSafeEqualString,
} from "../http.js";

const DEFAULT_GRAPH_VERSION = "v22.0";
const DEFAULT_BASE_URL = "https://graph.facebook.com";
const DEFAULT_TIMEOUT_MS = 10_000;
const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Documented Meta throughput / rate-limit error codes where nothing was accepted. */
const WHATSAPP_RETRYABLE_ERROR_CODES = new Set([130429, 131056, 80007]);
/** Documented Meta codes indicating recipient cannot receive messages. */
const WHATSAPP_RECIPIENT_UNAVAILABLE_CODES = new Set([131026, 131030, 131050]);
/** Meta code indicating the 24-hour customer service window has expired. */
const WHATSAPP_OUTSIDE_WINDOW_CODE = 131047;

const WHATSAPP_STATUS_VALUES = new Set(["sent", "delivered", "read", "failed"]);

const unixTimestampSchema = z.union([z.string(), z.number()]).transform((raw, ctx) => {
  const num = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(num) || num <= 0) {
    ctx.addIssue({ code: "custom", message: `Invalid Unix timestamp: ${String(raw)}` });
    return z.NEVER;
  }
  return new Date(num * 1000);
});

const whatsappMessageSchema = z.object({
  id: z.string().min(1),
  from: z.string().min(1),
  timestamp: unixTimestampSchema,
  type: z.string().min(1),
  text: z.object({ body: z.string() }).optional(),
  button: z.object({ text: z.string().optional(), payload: z.string().optional() }).optional(),
  interactive: z
    .object({
      type: z.string().optional(),
      button_reply: z.object({ id: z.string(), title: z.string() }).optional(),
      list_reply: z.object({ id: z.string(), title: z.string() }).optional(),
    })
    .optional(),
});

const whatsappStatusSchema = z.object({
  id: z.string().min(1),
  status: z.string().min(1),
  timestamp: unixTimestampSchema,
  biz_opaque_callback_data: z.string().optional(),
});

const whatsappChangeSchema = z.object({
  field: z.string(),
  value: z.object({
    metadata: z
      .object({
        phone_number_id: z.string().min(1),
        display_phone_number: z.string().optional(),
      })
      .optional(),
    messages: z.array(whatsappMessageSchema).optional(),
    statuses: z.array(whatsappStatusSchema).optional(),
  }),
});

const whatsappWebhookSchema = z.object({
  object: z.string(),
  entry: z
    .array(
      z.object({
        id: z.string(),
        changes: z.array(whatsappChangeSchema).default([]),
      }),
    )
    .default([]),
});

const whatsappSendSuccessSchema = z.object({
  messages: z.array(z.object({ id: z.string().min(1) })).min(1),
});

const whatsappErrorBodySchema = z.object({
  error: z.object({
    code: z.number().int().optional(),
    error_subcode: z.number().int().optional(),
    message: z.string().optional(),
  }),
});

export interface WhatsAppChallengeQuery {
  "hub.mode"?: string;
  "hub.verify_token"?: string;
  "hub.challenge"?: string;
}

export interface WhatsAppTemplateParameter {
  type: "text" | "currency" | "date_time";
  text?: string;
}

export interface WhatsAppTemplateComponent {
  type: "header" | "body" | "button";
  sub_type?: "quick_reply" | "url";
  index?: string;
  parameters: readonly WhatsAppTemplateParameter[];
}

export interface WhatsAppTemplateMessage {
  chatId: string;
  templateName: string;
  languageCode: string;
  components?: readonly WhatsAppTemplateComponent[];
  outboxKey: OutboxKey;
}

export interface WhatsAppChannelDeps {
  appSecret: string;
  accessToken: string;
  phoneNumberId: string;
  /** Meta Graph API version (e.g. "v22.0"). Defaults to "v22.0". */
  graphVersion?: string;
  /** Token used to verify Meta's GET webhook subscription challenge. */
  verifyToken?: string;
  /** Lookup for the most recent inbound message timestamp for a chat (24 h service window). */
  lastInboundAt?: (chatId: string) => Promise<Date | null>;
  /** Optional base URL override for Graph API (defaults to "https://graph.facebook.com"). */
  baseUrl?: string;
  /** HTTP fetch implementation (defaults to globalThis.fetch). */
  fetch?: typeof globalThis.fetch;
  /** Clock for service window and Retry-After calculations (defaults to systemClock). */
  clock?: Clock;
  /**
   * Overall timeout in ms for outbound HTTP sends (defaults to 10_000). An abort is classified as
   * ambiguous even if it fired before the socket connected, which is the safe direction.
   */
  timeoutMs?: number;
}

export interface WhatsAppChannel extends ChannelPort {
  readonly kind: "whatsapp";
  verifyChallenge(
    query: WhatsAppChallengeQuery | URLSearchParams,
  ): Result<string, ChannelVerifyError>;
  sendTemplate(
    message: WhatsAppTemplateMessage,
  ): Promise<Result<{ providerMessageId: ProviderMessageId }, ChannelSendError>>;
}

/** Computes Meta's `X-Hub-Signature-256` header value (`sha256=<hex>`) over raw body bytes. */
export function signWhatsAppPayload(rawBody: Uint8Array, appSecret: string): string {
  const digest = createHmac("sha256", appSecret).update(rawBody).digest("hex");
  return `sha256=${digest}`;
}

/** Verifies Meta's `X-Hub-Signature-256` header over the exact raw request bytes in constant time. */
export function verifyWhatsAppSignature(
  rawBody: Uint8Array,
  signatureHeader: string | undefined,
  appSecret: string,
): boolean {
  if (!signatureHeader?.startsWith("sha256=")) {
    return false;
  }
  const providedHex = signatureHeader.slice("sha256=".length);
  const expectedHex = createHmac("sha256", appSecret).update(rawBody).digest("hex");
  return timingSafeEqualHex(providedHex, expectedHex);
}

/** Verifies Meta's GET webhook verification challenge and returns the challenge string on success. */
export function verifyWhatsAppChallenge(
  query: WhatsAppChallengeQuery | URLSearchParams,
  verifyToken: string,
): Result<string, ChannelVerifyError> {
  const mode =
    query instanceof URLSearchParams ? (query.get("hub.mode") ?? undefined) : query["hub.mode"];
  const token =
    query instanceof URLSearchParams
      ? (query.get("hub.verify_token") ?? undefined)
      : query["hub.verify_token"];
  const challenge =
    query instanceof URLSearchParams
      ? (query.get("hub.challenge") ?? undefined)
      : query["hub.challenge"];

  if (mode !== "subscribe") {
    return err({ kind: "malformed", detail: `Unsupported hub.mode: ${mode ?? "<missing>"}` });
  }
  if (!challenge || challenge.length === 0) {
    return err({ kind: "malformed", detail: "Missing hub.challenge parameter" });
  }
  if (!token || verifyToken.length === 0 || !timingSafeEqualString(token, verifyToken)) {
    return err({ kind: "bad_signature" });
  }
  return ok(challenge);
}

function extractMessageText(message: z.output<typeof whatsappMessageSchema>): string | undefined {
  if (message.type === "text") {
    return message.text?.body;
  }
  if (message.type === "button") {
    return message.button?.text ?? message.button?.payload;
  }
  if (message.type === "interactive") {
    return (
      message.interactive?.button_reply?.title ??
      message.interactive?.list_reply?.title ??
      undefined
    );
  }
  return undefined;
}

const WHATSAPP_CAPABILITIES: ChannelCapabilities = {
  correlationKey: true,
  deliveryReceipts: true,
  serviceWindow: true,
  templates: true,
};

export function createWhatsAppChannel(deps: WhatsAppChannelDeps): WhatsAppChannel {
  // An empty app secret would make every signature forgeable (HMAC with a known empty key).
  if (deps.appSecret.length === 0) {
    throw new Error("WhatsApp appSecret must be non-empty");
  }
  if (deps.accessToken.length === 0 || deps.phoneNumberId.length === 0) {
    throw new Error("WhatsApp accessToken and phoneNumberId must be non-empty");
  }
  const graphVersion = deps.graphVersion ?? DEFAULT_GRAPH_VERSION;
  const baseUrl = (deps.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const clock = deps.clock ?? systemClock;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const messagesUrl = `${baseUrl}/${graphVersion}/${deps.phoneNumberId}/messages`;

  async function postMessage(
    payload: Record<string, unknown>,
  ): Promise<Result<{ providerMessageId: ProviderMessageId }, ChannelSendError>> {
    let response: Response;
    try {
      response = await fetchImpl(messagesUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${deps.accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: createTimeoutSignal(timeoutMs),
      });
    } catch (error: unknown) {
      throw classifySendNetworkError(error);
    }

    if (response.status === 429) {
      const retryAfterMs = parseRetryAfterMs(
        response.headers.get("retry-after"),
        clock.now().getTime(),
      );
      throw new RetryableError("WhatsApp Cloud API rate limit (HTTP 429)", { retryAfterMs });
    }

    if (response.status >= 500) {
      throw new AmbiguousSendError(`WhatsApp Cloud API returned HTTP ${response.status}`, {
        reason: "http_5xx",
        httpStatus: response.status,
      });
    }

    if (response.status >= 400 && response.status < 500) {
      let rawBody: unknown;
      try {
        rawBody = (await response.json()) as unknown;
      } catch {
        rawBody = undefined;
      }
      const parsedError = whatsappErrorBodySchema.safeParse(rawBody);
      const code = parsedError.success ? parsedError.data.error.code : undefined;
      const detail = parsedError.success
        ? `WhatsApp error ${code ?? response.status}: ${parsedError.data.error.message ?? "rejected"}`
        : `WhatsApp HTTP ${response.status} rejection`;

      if (code !== undefined && WHATSAPP_RETRYABLE_ERROR_CODES.has(code)) {
        const retryAfterMs = parseRetryAfterMs(
          response.headers.get("retry-after"),
          clock.now().getTime(),
        );
        throw new RetryableError(detail, { retryAfterMs });
      }
      if (code === WHATSAPP_OUTSIDE_WINDOW_CODE) {
        return err({ kind: "outside_service_window" });
      }
      if (code !== undefined && WHATSAPP_RECIPIENT_UNAVAILABLE_CODES.has(code)) {
        return err({ kind: "recipient_unavailable" });
      }
      return err({ kind: "rejected", detail });
    }

    if (response.status >= 200 && response.status < 300) {
      let rawBody: unknown;
      try {
        rawBody = (await response.json()) as unknown;
      } catch (error: unknown) {
        throw new AmbiguousSendError("WhatsApp returned unparseable JSON on 2xx response", {
          reason: "unparseable_response",
          httpStatus: response.status,
          cause: error,
        });
      }
      const parsed = whatsappSendSuccessSchema.safeParse(rawBody);
      if (!parsed.success) {
        throw new AmbiguousSendError("WhatsApp 2xx response missing messages[0].id", {
          reason: "unparseable_response",
          httpStatus: response.status,
        });
      }
      const firstMessage = parsed.data.messages[0];
      if (!firstMessage) {
        throw new AmbiguousSendError("WhatsApp 2xx response contained empty messages list", {
          reason: "unparseable_response",
          httpStatus: response.status,
        });
      }
      return ok({ providerMessageId: ProviderMessageId(firstMessage.id) });
    }

    throw new AmbiguousSendError(`WhatsApp returned unexpected HTTP status ${response.status}`, {
      reason: "unparseable_response",
      httpStatus: response.status,
    });
  }

  return {
    kind: "whatsapp",
    capabilities: WHATSAPP_CAPABILITIES,

    verifyChallenge(
      query: WhatsAppChallengeQuery | URLSearchParams,
    ): Result<string, ChannelVerifyError> {
      return verifyWhatsAppChallenge(query, deps.verifyToken ?? "");
    },

    async verifyAndParse(raw: RawInbound): Promise<Result<InboundEvent[], ChannelVerifyError>> {
      const signature = getHeader(raw.headers, "x-hub-signature-256");
      if (!verifyWhatsAppSignature(raw.body, signature, deps.appSecret)) {
        return err({ kind: "bad_signature" });
      }

      const decoded = parseUtf8Json(raw.body);
      if (!decoded.ok) {
        return err({ kind: "malformed", detail: decoded.detail });
      }

      const parsed = whatsappWebhookSchema.safeParse(decoded.value);
      if (!parsed.success) {
        return err({
          kind: "malformed",
          detail: parsed.error.issues
            .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
            .join("; "),
        });
      }

      if (parsed.data.object !== "whatsapp_business_account") {
        return err({
          kind: "unsupported",
          detail: `Unsupported WhatsApp webhook object: ${parsed.data.object}`,
        });
      }

      const events: InboundEvent[] = [];

      for (const entry of parsed.data.entry) {
        for (const change of entry.changes) {
          if (change.field !== "messages") {
            continue;
          }
          // One phone number per deployment (RND 6.1 step 3). A webhook for another number in
          // the same business account must not be answered from this number.
          const accountId = change.value.metadata?.phone_number_id ?? deps.phoneNumberId;
          if (accountId !== deps.phoneNumberId) {
            continue;
          }

          for (const msg of change.value.messages ?? []) {
            if (msg.from.includes(":") || msg.id.includes(":")) {
              return err({
                kind: "malformed",
                detail: "WhatsApp message chatId or messageId must not contain ':'",
              });
            }
            const text = extractMessageText(msg);
            if (text === undefined) {
              continue;
            }
            const inboundMessage: InboundMessage = {
              type: "message",
              channel: "whatsapp",
              accountId,
              chatId: msg.from,
              eventKey: eventKey({ chatId: msg.from, messageId: msg.id }),
              providerMessageId: ProviderMessageId(msg.id),
              senderId: msg.from,
              text,
              receivedAt: msg.timestamp,
            };
            events.push(inboundMessage);
          }

          for (const status of change.value.statuses ?? []) {
            if (!WHATSAPP_STATUS_VALUES.has(status.status)) {
              continue;
            }
            const inboundStatus: InboundStatus = {
              type: "status",
              channel: "whatsapp",
              accountId,
              providerMessageId: ProviderMessageId(status.id),
              status: status.status as InboundStatus["status"],
              ...(status.biz_opaque_callback_data && status.biz_opaque_callback_data.length > 0
                ? { outboxKey: OutboxKey(status.biz_opaque_callback_data) }
                : {}),
              occurredAt: status.timestamp,
            };
            events.push(inboundStatus);
          }
        }
      }

      return ok(events);
    },

    async send(
      message: OutboundText,
    ): Promise<Result<{ providerMessageId: ProviderMessageId }, ChannelSendError>> {
      return postMessage({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: message.chatId,
        type: "text",
        text: { body: message.text, preview_url: false },
        biz_opaque_callback_data: message.outboxKey,
      });
    },

    async sendTemplate(
      message: WhatsAppTemplateMessage,
    ): Promise<Result<{ providerMessageId: ProviderMessageId }, ChannelSendError>> {
      return postMessage({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: message.chatId,
        type: "template",
        template: {
          name: message.templateName,
          language: { code: message.languageCode },
          ...(message.components ? { components: message.components } : {}),
        },
        biz_opaque_callback_data: message.outboxKey,
      });
    },

    async serviceWindow(chatId: string): Promise<{ open: boolean; closesAt: Date | null }> {
      if (!deps.lastInboundAt) {
        return { open: false, closesAt: null };
      }
      const lastInbound = await deps.lastInboundAt(chatId);
      if (!lastInbound) {
        return { open: false, closesAt: null };
      }
      const closesAt = new Date(lastInbound.getTime() + SERVICE_WINDOW_MS);
      const open = clock.now().getTime() < closesAt.getTime();
      return { open, closesAt };
    },
  };
}
