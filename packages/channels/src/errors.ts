import { RetryableError } from "@keel/core";

export type AmbiguousSendReason =
  | "response_timeout"
  | "connection_reset"
  | "http_5xx"
  | "unparseable_response"
  | "unknown_network_error";

/**
 * Thrown by channel adapters when an outbound send fails after the request may already have
 * reached the provider (response timeout, connection reset, 5xx, unparseable 2xx response, or
 * unrecognized network failure). Callers must mark the outbox row `unknown` and NEVER retry
 * automatically.
 */
export class AmbiguousSendError extends Error {
  override readonly name = "AmbiguousSendError";
  readonly reason: AmbiguousSendReason;
  readonly httpStatus: number | undefined;

  constructor(
    message: string,
    options: { reason: AmbiguousSendReason; httpStatus?: number; cause?: unknown },
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.reason = options.reason;
    this.httpStatus = options.httpStatus;
  }
}

export function isAmbiguousSendError(error: unknown): error is AmbiguousSendError {
  return error instanceof AmbiguousSendError;
}

/**
 * Error codes known to happen before an HTTP request leaves the process: DNS lookup, TCP connect,
 * or a TLS handshake (certificate validation). These are safe to release the outbox claim and
 * retry. Generic TLS/SSL codes (`EPROTO`, `ERR_SSL_*`) are deliberately absent: they can also be
 * raised while reading the response after the request was written, so they stay ambiguous.
 */
const PRE_SEND_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "EADDRNOTAVAIL",
  "UND_ERR_CONNECT_TIMEOUT",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "ERR_TLS_HANDSHAKE_TIMEOUT",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "CERT_REVOKED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
]);

const TIMEOUT_ERROR_CODES = new Set([
  "ETIMEDOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

const TIMEOUT_ERROR_NAMES = new Set(["TimeoutError", "AbortError"]);

const CONNECTION_RESET_CODES = new Set([
  "ECONNRESET",
  "EPIPE",
  "ECONNABORTED",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
  "UND_ERR_ABORTED",
]);

function collectErrorSignals(error: unknown): {
  codes: string[];
  names: string[];
  message: string;
} {
  const codes: string[] = [];
  const names: string[] = [];
  let message = "Network error during channel send";

  let current: unknown = error;
  for (let depth = 0; depth < 6 && current !== undefined && current !== null; depth += 1) {
    if (typeof current === "object") {
      const record = current as {
        code?: unknown;
        name?: unknown;
        message?: unknown;
        cause?: unknown;
      };
      if (typeof record.code === "string" && record.code.length > 0) {
        codes.push(record.code);
      }
      if (typeof record.name === "string" && record.name.length > 0) {
        names.push(record.name);
      }
      if (depth === 0 && typeof record.message === "string" && record.message.length > 0) {
        message = record.message;
      }
      current = record.cause;
    } else {
      break;
    }
  }

  return { codes, names, message };
}

/**
 * Classifies a `fetch` rejection on a side-effecting send into either a safe pre-send
 * `RetryableError` or an `AmbiguousSendError` that forces the caller to record `unknown`.
 */
export function classifySendNetworkError(error: unknown): RetryableError | AmbiguousSendError {
  if (error instanceof RetryableError || error instanceof AmbiguousSendError) {
    return error;
  }

  const { codes, names, message } = collectErrorSignals(error);

  // Any sign that the request may have been written wins over a pre-send code deeper in the
  // cause chain: a wrong "retryable" can duplicate a message, a wrong "ambiguous" only asks staff.
  for (const code of codes) {
    if (TIMEOUT_ERROR_CODES.has(code)) {
      return new AmbiguousSendError(`Ambiguous send timeout (${code}): ${message}`, {
        reason: "response_timeout",
        cause: error,
      });
    }
    if (CONNECTION_RESET_CODES.has(code)) {
      return new AmbiguousSendError(`Ambiguous send connection reset (${code}): ${message}`, {
        reason: "connection_reset",
        cause: error,
      });
    }
  }

  for (const name of names) {
    if (TIMEOUT_ERROR_NAMES.has(name)) {
      return new AmbiguousSendError(`Ambiguous send timeout (${name}): ${message}`, {
        reason: "response_timeout",
        cause: error,
      });
    }
  }

  for (const code of codes) {
    if (PRE_SEND_ERROR_CODES.has(code)) {
      return new RetryableError(`Pre-send network failure (${code}): ${message}`, { cause: error });
    }
  }

  return new AmbiguousSendError(`Ambiguous send network error: ${message}`, {
    reason: "unknown_network_error",
    cause: error,
  });
}
