/** Keys whose values are message content or contact details. Their values are always replaced. */
export const SENSITIVE_KEYS: ReadonlySet<string> = new Set([
  "body",
  "text",
  "messagebody",
  "message_body",
  "content",
  "caption",
  "prompt",
  "completion",
  "phone",
  "phonenumber",
  "phone_number",
  "msisdn",
  "wa_id",
  "from",
  "to",
  "recipient",
  "email",
  "authorization",
  "cookie",
  "password",
  "token",
  "secret",
  "apikey",
  "api_key",
  "access_token",
]);

export const REDACTED = "[redacted]";
export const PHONE_REDACTED = "[phone]";

// International (+62...) or local Indonesian (08...) numbers, with common separators.
const PHONE_PATTERN = /(?:\+|\b00)[1-9][\d\s().-]{6,17}\d|\b0[1-9][\d\s.-]{6,13}\d\b/g;

/** Masks phone-number-like sequences inside free text. */
export function scrubPhoneNumbers(input: string): string {
  return input.replace(PHONE_PATTERN, (match) => {
    const digits = match.replace(/\D/g, "");
    return digits.length >= 8 && digits.length <= 15 ? PHONE_REDACTED : match;
  });
}

const MAX_DEPTH = 6;

/**
 * Returns a copy of a log payload with sensitive keys replaced and phone numbers masked in every
 * string. Errors are kept (type, message scrubbed, stack scrubbed).
 */
export function redactValue(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return scrubPhoneNumbers(value);
  if (value === null || typeof value !== "object") return value;
  if (depth >= MAX_DEPTH) return "[truncated]";
  if (value instanceof Error) {
    return {
      type: value.name,
      message: scrubPhoneNumbers(value.message),
      stack: value.stack === undefined ? undefined : scrubPhoneNumbers(value.stack),
    };
  }
  if (value instanceof Date) return value;
  if (Array.isArray(value)) return value.map((item) => redactValue(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value)) {
    out[key] = SENSITIVE_KEYS.has(key.toLowerCase()) ? REDACTED : redactValue(inner, depth + 1);
  }
  return out;
}
