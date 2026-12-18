import { createHash, timingSafeEqual } from "node:crypto";

/** Case-insensitive header lookup for `RawInbound.headers`. */
export function getHeader(
  headers: Readonly<Record<string, string | undefined>>,
  name: string,
): string | undefined {
  const direct = headers[name];
  if (direct !== undefined) {
    return direct;
  }
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) {
      return value;
    }
  }
  return undefined;
}

/**
 * Constant-time string comparison that does not leak length information by comparing SHA-256
 * digests with `timingSafeEqual`.
 */
export function timingSafeEqualString(a: string, b: string): boolean {
  const digestA = createHash("sha256").update(a, "utf8").digest();
  const digestB = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(digestA, digestB);
}

/** Constant-time comparison of two equal-format hex digests (case-insensitive). */
export function timingSafeEqualHex(aHex: string, bHex: string): boolean {
  if (aHex.length !== bHex.length || aHex.length === 0 || aHex.length % 2 !== 0) {
    return false;
  }
  if (!/^[0-9a-f]+$/i.test(aHex) || !/^[0-9a-f]+$/i.test(bHex)) {
    return false;
  }
  const aBuf = Buffer.from(aHex, "hex");
  const bBuf = Buffer.from(bHex, "hex");
  if (aBuf.length !== bBuf.length) {
    return false;
  }
  return timingSafeEqual(aBuf, bBuf);
}

/** Parses an HTTP `Retry-After` header (delta seconds or HTTP-date) into milliseconds. */
export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs: number,
): number | undefined {
  if (!headerValue) {
    return undefined;
  }
  const trimmed = headerValue.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) ? Math.max(0, Math.round(seconds * 1000)) : undefined;
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    return Math.max(0, parsedDate - nowMs);
  }
  return undefined;
}

/** Combines an optional timeout with an optional caller `AbortSignal`. */
export function createTimeoutSignal(
  timeoutMs: number | undefined,
  externalSignal?: AbortSignal,
): AbortSignal | undefined {
  const hasTimeout = timeoutMs !== undefined && timeoutMs > 0;
  if (hasTimeout && externalSignal) {
    return AbortSignal.any([externalSignal, AbortSignal.timeout(timeoutMs)]);
  }
  if (hasTimeout) {
    return AbortSignal.timeout(timeoutMs);
  }
  return externalSignal;
}

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

/** Decodes raw UTF-8 bytes and parses JSON without throwing untyped exceptions. */
export function parseUtf8Json(
  body: Uint8Array,
): { ok: true; value: unknown } | { ok: false; detail: string } {
  let text: string;
  try {
    text = UTF8_DECODER.decode(body);
  } catch {
    return { ok: false, detail: "Request body is not valid UTF-8" };
  }
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false, detail: "Request body is not valid JSON" };
  }
}
