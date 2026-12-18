import { Agent, fetch as undiciFetch } from "undici";

/** RND 6.2 step 2c: connect timeout before the socket connected. */
export const SEND_CONNECT_TIMEOUT_MS = 5_000;
/** RND 6.2 step 2c: response timeout once the request was written. */
export const SEND_RESPONSE_TIMEOUT_MS = 10_000;

/**
 * `fetch` for channel sends with the 5 s connect / 10 s response split (channels QA, RND 6.2).
 * A connect-phase timeout surfaces as `UND_ERR_CONNECT_TIMEOUT` in `err.cause.code`, which the
 * channel adapters classify as a known pre-send failure (retryable after the claim is released).
 * Header and body timeouts surface as `UND_ERR_HEADERS_TIMEOUT` / `UND_ERR_BODY_TIMEOUT`, which
 * stay ambiguous. The adapters' own 10 s `AbortSignal` remains as the overall cap, and undici
 * performs no retries.
 */
export function createSendFetch(
  options: { connectTimeoutMs?: number; responseTimeoutMs?: number } = {},
): typeof globalThis.fetch {
  const responseTimeout = options.responseTimeoutMs ?? SEND_RESPONSE_TIMEOUT_MS;
  const dispatcher = new Agent({
    connect: { timeout: options.connectTimeoutMs ?? SEND_CONNECT_TIMEOUT_MS },
    headersTimeout: responseTimeout,
    bodyTimeout: responseTimeout,
  });
  const sendFetch = (
    input: Parameters<typeof undiciFetch>[0],
    init?: Parameters<typeof undiciFetch>[1],
  ) => undiciFetch(input, { ...init, dispatcher, redirect: "manual" });
  // undici's Request/Response types are structurally the same as the global ones at runtime.
  return sendFetch as unknown as typeof globalThis.fetch;
}
