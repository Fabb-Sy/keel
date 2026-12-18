import type { LlmError } from "@keel/core";
import { APICallError } from "ai";

/**
 * How a failed model call is handled:
 * - `transient`: try the fallback route, otherwise throw `RetryableError` (LLM calls are
 *   idempotent, so timeouts, 429, 5xx and connection failures are all safe to retry).
 * - `result`: a permanent business outcome, returned as `Result` and never retried.
 * - `fatal`: a configuration or programmer error (bad key, unknown model); thrown as is.
 */
export type ErrorClass =
  | { type: "transient"; reason: TransientReason; retryAfterMs?: number }
  | { type: "result"; error: LlmError }
  | { type: "fatal" };

export type TransientReason =
  "timeout" | "rate_limited" | "server_error" | "network" | "circuit_open";

const NETWORK_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
]);

const PRE_SEND_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT",
  "ENETUNREACH",
  "EHOSTUNREACH",
]);

export function failedBeforeRequest(error: unknown): boolean {
  if (APICallError.isInstance(error) && error.statusCode !== undefined) return false;
  const code = errorCode(error);
  return code !== undefined && PRE_SEND_CODES.has(code);
}

const CONTEXT_TOO_LONG =
  /context(\s|_)?(length|window)|too many tokens|maximum.*tokens|token limit|prompt is too long/i;

function errorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && typeof current === "object" && current !== null; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string") return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && error.name === "TimeoutError";
}

function retryAfterMs(
  headers: Record<string, string> | undefined,
  now: number,
): number | undefined {
  const value = Object.entries(headers ?? {})
    .find(([name]) => name.toLowerCase() === "retry-after")?.[1]
    .trim();
  if (!value) return;
  if (/^\d+(?:\.\d+)?$/.test(value)) {
    const delay = Math.ceil(Number(value) * 1000);
    return Number.isSafeInteger(delay) ? delay : undefined;
  }
  if (!/[a-z]/i.test(value)) return;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

export function classifyError(error: unknown, now = Date.now()): ErrorClass {
  if (isTimeout(error)) return { type: "transient", reason: "timeout" };

  if (APICallError.isInstance(error)) {
    const status = error.statusCode;
    if (status === 429) {
      const after = retryAfterMs(error.responseHeaders, now);
      return after === undefined
        ? { type: "transient", reason: "rate_limited" }
        : { type: "transient", reason: "rate_limited", retryAfterMs: after };
    }
    if (status === 408) return { type: "transient", reason: "timeout" };
    if (status !== undefined && status >= 500 && status < 600)
      return { type: "transient", reason: "server_error" };
    if (status === 413) return { type: "result", error: { kind: "context_too_long" } };
    if (status === 400 && CONTEXT_TOO_LONG.test(`${error.message} ${error.responseBody ?? ""}`)) {
      return { type: "result", error: { kind: "context_too_long" } };
    }
    if (status === undefined) {
      if (isTimeout(error.cause)) return { type: "transient", reason: "timeout" };
      const code = errorCode(error);
      if (code !== undefined && NETWORK_CODES.has(code)) {
        return { type: "transient", reason: "network" };
      }
    }
    return { type: "fatal" };
  }

  const code = errorCode(error);
  if (code !== undefined && NETWORK_CODES.has(code))
    return { type: "transient", reason: "network" };
  return { type: "fatal" };
}
