/** Keys whose values are message content or contact details. Their values are always replaced. */
export const SENSITIVE_KEYS: ReadonlySet<string> = new Set([
  "body",
  "message",
  "msg",
  "messages",
  "stack",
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
  "databaseurl",
  "logpseudonymkey",
  "healthcheckspingurl",
  "otelexporterotlpendpoint",
  "setcookie",
  "chatid",
  "senderid",
  "phonee164",
]);

export const REDACTED = "[redacted]";
export const PHONE_REDACTED = "[phone]";

// International (+62...) or local Indonesian (08...) numbers, with common separators.
const PHONE_PATTERN = /(?:\+|\b00|\b(?=0[1-9]|62[1-9]))\d(?:[ \t().-]*\d){7,}/g;

/** Masks phone-number-like sequences inside free text. */
export function scrubPhoneNumbers(input: string): string {
  return input
    .replace(/postgres(?:ql)?:\/\/[^\s]+|Bearer\s+[^\s]+/gi, REDACTED)
    .replace(PHONE_PATTERN, PHONE_REDACTED);
}

const MAX_DEPTH = 6;

/**
 * Returns a copy of a log payload with sensitive keys replaced and phone numbers masked in every
 * string. Only keep the error type because messages and stacks can contain request data.
 */
export function redactValue(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return scrubPhoneNumbers(value);
  if (value === null || typeof value !== "object") return value;
  if (depth >= MAX_DEPTH) return "[truncated]";
  if (value instanceof Error) {
    return { type: scrubPhoneNumbers(value.name) };
  }
  if (value instanceof Date) return value;
  if (Array.isArray(value)) return value.map((item) => redactValue(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value)) {
    if (key === "__proto__" || key === "toString" || key === "toJSON") continue;
    const normalized = key.toLowerCase().replace(/[-_]/g, "");
    const sensitive =
      SENSITIVE_KEYS.has(normalized) ||
      SENSITIVE_KEYS.has(key.toLowerCase()) ||
      /(?:apikey|token|password|secret)$/.test(normalized);
    out[key] = sensitive ? REDACTED : redactValue(inner, depth + 1);
  }
  return out;
}
