import type { TelegramChannel, WhatsAppChannel } from "@keel/channels";
import type { ChannelPort, InboundEvent, RawInbound } from "@keel/core";
import type { Logger } from "@keel/observability";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { Intake, IntakeOutcome } from "./intake.js";

/** RND 6.1: provider webhook bodies are at most 256 KB. */
export const WEBHOOK_BODY_LIMIT_BYTES = 256 * 1024;

export interface WebhookRouteDeps {
  intake: Intake;
  telegram?: TelegramChannel;
  whatsapp?: WhatsAppChannel;
  logger: Logger;
}

async function rawInbound(c: Context): Promise<RawInbound> {
  const headers: Record<string, string> = {};
  c.req.raw.headers.forEach((value, key) => {
    headers[key] = value;
  });
  return { headers, body: new Uint8Array(await c.req.arrayBuffer()) };
}

const CALLBACK_REPLIES: Record<string, string> = {
  recorded: "Recorded.",
  duplicate: "Already recorded.",
  not_staff: "You are not allowed to approve this.",
  bad_payload: "This button is no longer valid.",
};

/**
 * Provider webhooks (RND 6.1): limits, then signature verification on the raw body, then one
 * intake transaction per event. `200` only after every event is committed; `500` otherwise so the
 * provider redelivers (duplicates are dropped by the inbox key).
 */
export function createWebhookRoutes(deps: WebhookRouteDeps): Hono {
  const app = new Hono();
  const limit = bodyLimit({
    maxSize: WEBHOOK_BODY_LIMIT_BYTES,
    onError: (c) => c.json({ error: "payload_too_large" }, 413),
  });

  async function handle(
    c: Context,
    channel: ChannelPort,
  ): Promise<{ response: Response; events: InboundEvent[]; outcomes: IntakeOutcome[] }> {
    const parsed = await channel.verifyAndParse(await rawInbound(c));
    if (!parsed.ok) {
      const status = parsed.error.kind === "bad_signature" ? 401 : 400;
      if (status === 400) deps.logger.warn({ channel: channel.kind }, "malformed webhook body");
      return {
        response: c.json({ error: status === 401 ? "unauthorized" : "bad_request" }, status),
        events: [],
        outcomes: [],
      };
    }
    try {
      const outcomes = await deps.intake.ingest(parsed.value);
      return { response: c.json({ ok: true }, 200), events: parsed.value, outcomes };
    } catch {
      deps.logger.error({ channel: channel.kind }, "webhook intake failed");
      return { response: c.json({ error: "intake_failed" }, 500), events: [], outcomes: [] };
    }
  }

  const { telegram, whatsapp } = deps;

  if (telegram) {
    app.post("/telegram", limit, async (c) => {
      const result = await handle(c, telegram);
      // Answer button presses after commit; a failure here must not fail the webhook.
      for (const outcome of result.outcomes) {
        const reply = callbackReply(outcome, result);
        if (!reply) continue;
        try {
          await telegram.answerCallbackQuery(reply.id, { text: reply.text });
        } catch {
          deps.logger.warn("answerCallbackQuery failed");
        }
      }
      return result.response;
    });
  }

  if (whatsapp) {
    app.get("/whatsapp", (c) => {
      const verified = whatsapp.verifyChallenge(new URL(c.req.url).searchParams);
      if (!verified.ok) return c.text("forbidden", 403);
      return c.text(verified.value, 200);
    });
    app.post("/whatsapp", limit, async (c) => (await handle(c, whatsapp)).response);
  }

  return app;
}

function callbackReply(
  outcome: IntakeOutcome,
  result: { events: InboundEvent[]; outcomes: IntakeOutcome[] },
): { id: string; text: string } | undefined {
  if (outcome.kind === "approval_refused") {
    return { id: outcome.callbackQueryId, text: CALLBACK_REPLIES[outcome.reason] ?? "" };
  }
  const event = result.events[result.outcomes.indexOf(outcome)];
  if (event?.type !== "message" || !event.providerMessageId.startsWith("cb-")) return undefined;
  const id = event.providerMessageId.slice("cb-".length);
  if (outcome.kind === "duplicate") return { id, text: CALLBACK_REPLIES.duplicate ?? "" };
  if (outcome.kind === "recorded") return { id, text: CALLBACK_REPLIES.recorded ?? "" };
  return undefined;
}
