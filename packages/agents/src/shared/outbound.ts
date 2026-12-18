import type { Language } from "./text.js";

/** Every proactive message ends with a way out, in the recipient's language. */
export const OPT_OUT_FOOTER: Record<Language, string> = {
  id: "Balas STOP atau BERHENTI jika tidak ingin menerima pesan seperti ini lagi.",
  en: "Reply STOP if you no longer want to receive messages like this.",
};

export function withOptOutFooter(body: string, language: Language): string {
  return `${body.trim()}\n\n${OPT_OUT_FOOTER[language]}`;
}

/**
 * Fills `{name}` placeholders. The model writes placeholders instead of real names, so personal
 * data never enters the prompt. Returns `null` when the draft uses a placeholder we did not
 * provide, or leaves braces behind.
 */
export function fillPlaceholders(text: string, values: Record<string, string>): string | null {
  let unknown = false;
  const filled = text.replace(/\{([a-z_]+)\}/g, (_, key: string) => {
    const value = values[key];
    if (!Object.hasOwn(values, key) || value === undefined) {
      unknown = true;
      return "";
    }
    return value;
  });
  if (unknown || /[{}]/.test(filled)) return null;
  return filled;
}
