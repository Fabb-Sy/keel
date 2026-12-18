export {
  AmbiguousSendError,
  type AmbiguousSendReason,
  classifySendNetworkError,
  isAmbiguousSendError,
} from "./errors.js";
export {
  type ControlIntent,
  detectControlIntent,
  normalizeControlText,
} from "./intent.js";
export {
  createTelegramChannel,
  signTelegramCallbackData,
  TELEGRAM_MAX_CALLBACK_DATA_BYTES,
  type TelegramApprovalAction,
  type TelegramChannel,
  type TelegramChannelDeps,
  type TelegramLongPollingOptions,
  type TelegramPollingHandle,
  verifyTelegramCallbackData,
  verifyTelegramSecretToken,
} from "./telegram/bot-api.js";
export {
  createTokenBucketRateLimiter,
  createWebChatLimits,
  type RateLimitDecision,
  type SessionAdmission,
  type TokenBucketOptions,
  type TokenBucketRateLimiter,
  type WebChatLimits,
  type WebChatLimitsOptions,
} from "./webchat/rate-limit.js";
export {
  type IssueSessionTokenOptions,
  issueWebChatSessionToken,
  type VerifySessionTokenOptions,
  verifyWebChatSessionToken,
  type WebChatSession,
  type WebChatTokenClaims,
  type WebChatTokenError,
} from "./webchat/token.js";
export { WEB_CHAT_HTML, WEB_CHAT_HTML_URL } from "./webchat/ui.js";
export {
  createWebChatChannel,
  formatWebChatSseEvent,
  type WebChatChannel,
  type WebChatChannelDeps,
  type WebChatOutboundEvent,
} from "./webchat/web-chat.js";
export {
  createWhatsAppChannel,
  signWhatsAppPayload,
  verifyWhatsAppChallenge,
  verifyWhatsAppSignature,
  type WhatsAppChallengeQuery,
  type WhatsAppChannel,
  type WhatsAppChannelDeps,
  type WhatsAppTemplateComponent,
  type WhatsAppTemplateMessage,
  type WhatsAppTemplateParameter,
} from "./whatsapp/cloud-api.js";
