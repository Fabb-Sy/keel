import { AmbiguousSendError, classifySendNetworkError } from "@keel/channels";
import {
  type ChannelKind,
  type ChannelPort,
  type ChannelSendError,
  err,
  type OutboundText,
  ok,
  ProviderMessageId,
  type Result,
  RetryableError,
} from "@keel/core";
import type { StaffNotifier } from "../../src/roles/worker/index.js";

export type SendBehavior =
  | "ok"
  | "rate_limit"
  | "reject"
  | "refused"
  | "timeout"
  | "http_5xx"
  | "type_error"
  | "throw_after_accept";

/**
 * Fake provider. `calls` counts every send attempt; `reached` counts the ones that reached the
 * provider (anything but a pre-send failure), which is what the RND 6.2 tests assert on.
 */
export function createFakeChannel(kind: ChannelKind, options: { serviceWindow?: boolean } = {}) {
  const script = new Map<string, SendBehavior[]>();
  const calls: OutboundText[] = [];
  const reached: OutboundText[] = [];
  let windowOpen = true;
  let sequence = 0;

  const next = (chatId: string): SendBehavior => {
    const queue = script.get(chatId);
    if (!queue || queue.length === 0) return "ok";
    return queue.length === 1 ? (queue[0] ?? "ok") : (queue.shift() ?? "ok");
  };

  const channel: ChannelPort = {
    kind,
    capabilities: {
      correlationKey: kind === "whatsapp",
      deliveryReceipts: kind === "whatsapp",
      serviceWindow: options.serviceWindow ?? false,
      templates: false,
    },
    async verifyAndParse() {
      return err({ kind: "unsupported", detail: "fake" });
    },
    async send(
      message,
    ): Promise<Result<{ providerMessageId: ProviderMessageId }, ChannelSendError>> {
      calls.push(message);
      const behavior = next(message.chatId);
      if (behavior === "rate_limit")
        throw new RetryableError("rate limited", { retryAfterMs: 120_000 });
      if (behavior === "refused") {
        throw classifySendNetworkError(
          Object.assign(new TypeError("fetch failed"), {
            cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
          }),
        );
      }
      reached.push(message);
      switch (behavior) {
        case "reject":
          return err({ kind: "rejected", detail: "chat_not_found" });
        case "timeout":
          throw new AmbiguousSendError("response timeout", { reason: "response_timeout" });
        case "http_5xx":
          throw new AmbiguousSendError("bad gateway", { reason: "http_5xx", httpStatus: 502 });
        case "type_error":
          throw new TypeError("cannot read properties of undefined");
        default:
          sequence += 1;
          return ok({ providerMessageId: ProviderMessageId(`${kind}-${sequence}`) });
      }
    },
    async serviceWindow() {
      return { open: windowOpen, closesAt: null };
    },
  };

  return {
    channel,
    calls,
    reached,
    script: (chatId: string, behaviors: SendBehavior[]) => script.set(chatId, [...behaviors]),
    setWindowOpen: (open: boolean) => {
      windowOpen = open;
    },
    reachedFor: (chatId: string) => reached.filter((call) => call.chatId === chatId).length,
    callsFor: (chatId: string) => calls.filter((call) => call.chatId === chatId).length,
  };
}

export function createRecordingNotifier() {
  const alerts: Parameters<StaffNotifier["notify"]>[0][] = [];
  const notifier: StaffNotifier = {
    async notify(input) {
      alerts.push(input);
    },
  };
  return { notifier, alerts };
}

export function createFakeFlags() {
  const state = { outbound: true, draining: false, agentsOff: new Set<string>() };
  return {
    state,
    flags: {
      async outboundEnabled(agent?: string) {
        return state.outbound && (agent === undefined || !state.agentsOff.has(agent));
      },
      async isDraining() {
        return state.draining;
      },
    },
  };
}

let counter = 0;
const nextCounter = () => {
  counter += 1;
  return counter;
};
/** Unique synthetic chat id per test, so scripts and counts never collide. */
export const newChatId = () => `${Date.now() % 1_000_000}${nextCounter()}`;
