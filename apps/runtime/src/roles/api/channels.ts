import {
  createTelegramChannel,
  createWebChatChannel,
  createWhatsAppChannel,
  type TelegramChannel,
  type WebChatChannel,
  type WhatsAppChannel,
} from "@keel/channels";
import type { Config } from "@keel/config";
import { clientIpFromHeader } from "./client-ip.js";
import type { ApiEnv } from "./env.js";

/**
 * Channel adapters for this deployment. Build them once in the composition root and hand the same
 * instances to the api and worker roles: the web chat delivers replies to SSE subscribers held in
 * memory, so the worker must send through the instance the api role streams from.
 */
export interface RuntimeChannels {
  telegram?: TelegramChannel;
  whatsapp?: WhatsAppChannel;
  webChat?: WebChatChannel;
}

/** Creates the adapters that are configured. A partly configured channel is a startup error. */
export function createChannelsFromEnv(config: Config, env: ApiEnv): RuntimeChannels {
  const channels: RuntimeChannels = {};

  if (config.TELEGRAM_BOT_TOKEN) {
    if (!env.TELEGRAM_WEBHOOK_SECRET || !env.TELEGRAM_CALLBACK_SECRET) {
      throw new Error(
        "TELEGRAM_BOT_TOKEN is set: TELEGRAM_WEBHOOK_SECRET and TELEGRAM_CALLBACK_SECRET are required",
      );
    }
    channels.telegram = createTelegramChannel({
      botToken: config.TELEGRAM_BOT_TOKEN,
      secretToken: env.TELEGRAM_WEBHOOK_SECRET,
      callbackSecret: env.TELEGRAM_CALLBACK_SECRET,
    });
  }

  const wa = [
    config.WHATSAPP_ACCESS_TOKEN,
    config.WHATSAPP_PHONE_NUMBER_ID,
    config.WHATSAPP_APP_SECRET,
  ];
  if (wa.some((value) => value !== undefined)) {
    if (
      !config.WHATSAPP_ACCESS_TOKEN ||
      !config.WHATSAPP_PHONE_NUMBER_ID ||
      !config.WHATSAPP_APP_SECRET
    ) {
      throw new Error(
        "WhatsApp is partly configured: set WHATSAPP_ACCESS_TOKEN, WHATSAPP_PHONE_NUMBER_ID and WHATSAPP_APP_SECRET",
      );
    }
    channels.whatsapp = createWhatsAppChannel({
      accessToken: config.WHATSAPP_ACCESS_TOKEN,
      phoneNumberId: config.WHATSAPP_PHONE_NUMBER_ID,
      appSecret: config.WHATSAPP_APP_SECRET,
      ...(config.WHATSAPP_VERIFY_TOKEN ? { verifyToken: config.WHATSAPP_VERIFY_TOKEN } : {}),
    });
  }

  if (env.WEBCHAT_SESSION_SECRET) {
    const header = env.WEBCHAT_CLIENT_IP_HEADER?.toLowerCase();
    channels.webChat = createWebChatChannel({
      sessionSecret: env.WEBCHAT_SESSION_SECRET,
      maxTextLength: 1_000,
      ...(env.WEBCHAT_ALLOWED_ORIGIN ? { allowedOrigin: env.WEBCHAT_ALLOWED_ORIGIN } : {}),
      ...(header ? { resolveClientIp: (raw) => clientIpFromHeader(raw.headers[header]) } : {}),
    });
  }

  return channels;
}
