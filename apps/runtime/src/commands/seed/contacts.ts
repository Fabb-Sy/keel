/**
 * Synthetic identities. Display labels identify only a synthetic role and sequence.
 *
 * Contact scheme (cannot reach a real subscriber):
 * - Phone: `+62 0000 RR NNNNN`. Indonesian numbers drop the trunk `0` after the `+62` country
 *   code (mobiles start `+628`, landlines `+62` + area code 2-9), so no assigned number starts
 *   with `+620`. `RR` is the role (`11` student, `21` guardian, `31` traffic visitor, `41` sales
 *   lead) and `NNNNN`
 *   a sequence number. The result only matches the E.164 string shape.
 * - Telegram: `<telegram_username_prefix><NNNN>`, for example `synth_learner_0042`, and
 *   `synth_lead_<NNNN>` for sales leads. Telegram's
 *   `chat_id` must be an integer or `@username`; a bare non-numeric string is rejected by the Bot
 *   API, so a send to it can never be delivered. It contains no `:` so it is a valid event key part.
 * - Email: `<local>@synthetic.demo-academy.example`. `.example` is reserved by RFC 2606.
 */
export const SYNTHETIC_PHONE_PREFIX = "+620000";

export const PHONE_ROLE = { student: "11", guardian: "21", traffic: "31", lead: "41" } as const;
export type PhoneRole = keyof typeof PHONE_ROLE;

export function syntheticPhone(role: PhoneRole, sequence: number): string {
  if (!Number.isInteger(sequence) || sequence < 0 || sequence > 99_999) {
    throw new Error(`synthetic phone sequence out of range: ${sequence}`);
  }
  return `${SYNTHETIC_PHONE_PREFIX}${PHONE_ROLE[role]}${String(sequence).padStart(5, "0")}`;
}

/** True only for numbers in the reserved synthetic range. */
export function isSyntheticPhone(value: string): boolean {
  return /^\+620000(11|21|31|41)\d{5}$/.test(value);
}

export function syntheticTelegramChatId(prefix: string, sequence: number): string {
  if (!/^synth_learner_g?$/.test(prefix) || !Number.isSafeInteger(sequence) || sequence < 0)
    throw new Error("invalid synthetic Telegram identifier");
  return `${prefix}${String(sequence).padStart(4, "0")}`;
}

export function syntheticEmail(domain: string, localPart: string): string {
  if (!/^(?:[a-z0-9-]+\.)+example$|^example\.com$/.test(domain) || !/^[a-z0-9.]+$/.test(localPart))
    throw new Error("invalid synthetic email");
  return `${localPart}@${domain}`;
}

/** Synthetic Telegram and web chat identifiers of a sales lead (never a deliverable address). */
export function syntheticLeadChatId(channel: "telegram" | "web", sequence: number): string {
  if (!Number.isSafeInteger(sequence) || sequence < 0 || sequence > 99_999)
    throw new Error("invalid synthetic lead identifier");
  const label = String(sequence).padStart(4, "0");
  return channel === "telegram" ? `synth_lead_${label}` : `synth_web_lead_${label}`;
}
