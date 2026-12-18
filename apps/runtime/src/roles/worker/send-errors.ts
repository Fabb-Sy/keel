import { Error as DBOSErrors } from "@dbos-inc/dbos-sdk";
import { RetryableError } from "@keel/core";

/**
 * A known pre-send failure whose outbox claim was released (and committed) in the same attempt
 * (RND 6.2 step 2d). Only this error is retried by the send step.
 */
export class ClaimReleasedError extends RetryableError {
  readonly claimReleased = true as const;
}

/**
 * The claim could not be released after a pre-send failure (database down, or the row moved).
 * Never retried: the row stays `sending` and the reconciler routes it to `unknown`.
 */
export class ClaimReleaseFailedError extends Error {
  override readonly name = "ClaimReleaseFailedError";
  readonly releaseFailed = true as const;
}

/**
 * `shouldRetry` for send steps: true only for a `RetryableError` carrying `claimReleased: true`.
 * Everything else, `DBOSStepTimeoutError` included, is rejected.
 */
export function shouldRetrySend(error: unknown): boolean {
  return (
    error instanceof RetryableError && (error as { claimReleased?: unknown }).claimReleased === true
  );
}

/** `shouldRetry` for idempotent steps (LLM, reads): transient errors and step timeouts. */
export function shouldRetryIdempotent(error: unknown): boolean {
  return error instanceof RetryableError || error instanceof DBOSErrors.DBOSStepTimeoutError;
}

const MAX_RETRIES_ERROR_CODE = 23;

/**
 * DBOS throws `DBOSMaxStepRetriesError` after the last attempt. On workflow replay the recorded
 * error comes back deserialized (a plain `Error`), so the DBOS error code is checked as well.
 */
export function isMaxRetriesError(error: unknown): boolean {
  return (
    error instanceof DBOSErrors.DBOSMaxStepRetriesError ||
    (typeof error === "object" &&
      error !== null &&
      (error as { dbosErrorCode?: unknown }).dbosErrorCode === MAX_RETRIES_ERROR_CODE)
  );
}

/** Also true for a replayed (deserialized) `ClaimReleaseFailedError`. */
export function isClaimReleaseFailed(error: unknown): boolean {
  return (
    error instanceof ClaimReleaseFailedError ||
    (typeof error === "object" &&
      error !== null &&
      (error as { releaseFailed?: unknown }).releaseFailed === true)
  );
}

const STEP_TIMEOUT_ERROR_CODE = 31;

/**
 * Transient failure of an idempotent step (LLM, reads). Checked by class and, because a replayed
 * workflow sees the recorded error deserialized, also by `name` and DBOS error code, so the
 * decision is the same on first run and on recovery.
 */
export function isTransientStepError(error: unknown): boolean {
  if (shouldRetryIdempotent(error)) return true;
  if (typeof error !== "object" || error === null) return false;
  const record = error as { name?: unknown; dbosErrorCode?: unknown };
  return record.name === "RetryableError" || record.dbosErrorCode === STEP_TIMEOUT_ERROR_CODE;
}
