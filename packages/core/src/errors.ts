/**
 * A transient infrastructure failure that is safe to retry (connection refused before the request
 * left, DNS failure, 429 or 5xx where the provider guarantees nothing was accepted). Only DBOS step
 * retries handle it; SDK and HTTP client retries stay off so retry layers never stack.
 *
 * Do not throw this for an ambiguous outcome of a side-effecting call (timeout or reset after the
 * request was written). Record that as `unknown` instead.
 */
export class RetryableError extends Error {
  override readonly name = "RetryableError";
  readonly retryAfterMs: number | undefined;

  constructor(message: string, options?: { cause?: unknown; retryAfterMs?: number }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.retryAfterMs = options?.retryAfterMs;
  }
}

export function isRetryableError(error: unknown): error is RetryableError {
  return error instanceof RetryableError;
}
