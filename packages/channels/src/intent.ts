export type ControlIntent = "opt_out" | "human" | "none";

/**
 * Normalizes inbound user text for deterministic control-keyword matching:
 * NFKC normalization, lowercasing, apostrophe stripping, punctuation removal, and whitespace
 * collapsing.
 */
export function normalizeControlText(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Splits text into clauses on sentence punctuation, then normalizes each clause. */
function normalizedClauses(text: string): string[] {
  return text
    .normalize("NFKC")
    .split(/[,.;:!?\n\r]+/u)
    .map(normalizeControlText)
    .filter((clause) => clause.length > 0);
}

/**
 * Courtesy words that may surround a control phrase without changing its meaning
 * ("tolong berhenti ya", "please stop now", "jangan hubungi saya lagi").
 */
const FILLER =
  "(?:please|pls|plz|tolong|mohon|ya|yah|dong|deh|sih|min|admin|kak|kakak|gan|sis|thanks|thank you|makasih|terima kasih|now|right now|sekarang|sekarang juga|ok|oke|okay|aja|saja|lagi|again|anymore|any more|sudah|udah|cukup|hi|halo|hai)";

/** Optional "I want to" prefix ("I want to opt out", "saya mau berhenti"). */
const WANT =
  "(?:i want to|i would like to|id like to|i wanna|saya mau|saya ingin|aku mau|aku ingin|mau|ingin|pengen|pingin)";

const ME = "(?:saya|aku|sy|gue|gw)";

/** Whole-clause opt-out phrases. A clause must consist of exactly one of these plus fillers. */
const OPT_OUT_CORE = [
  // Bare keywords with an optional object: "stop", "berhenti kirim pesan", "unsubscribe me".
  `(?:stop|berhenti|unsubscribe|unsub|opt out|optout|stopall|stop all)(?: (?:kirim(?: pesan)?|kirimi ${ME}|mengirim(?: pesan)?|chat|pesan|langganan|berlangganan|hubungi ${ME}|hubungin ${ME}|menghubungi ${ME}|messaging(?: me)?|messages|texting(?: me)?|sending(?: me)?(?: messages)?|contacting me|me))?`,
  `(?:opt me out|remove me|remove my number|hapus nomor ${ME}|hapus kontak ${ME})`,
  `(?:jangan|jgn) (?:hubungi|hubungin|chat|kirimi|wa|sms) ${ME}`,
  `(?:jangan|jgn) kirim(?:i)? pesan(?: (?:ke|kepada) ${ME})?`,
  "(?:do not|dont|never) (?:message|text|contact) me",
  "(?:do not|dont|never) send me (?:any )?(?:more )?messages",
  `(?:${ME} )?(?:tidak|tdk|gak|ga|nggak|ngga|enggak) (?:mau|ingin) (?:dihubungi|dichat|dikirimi pesan|menerima pesan)`,
].join("|");

const OPT_OUT_CLAUSE = new RegExp(
  `^(?:${FILLER} )*(?:${WANT} )?(?:${OPT_OUT_CORE})(?: ${FILLER})*$`,
);
const FILLER_CLAUSE = new RegExp(`^${FILLER}(?: ${FILLER})*$`);

/**
 * Whole-message opt-out: every clause is an opt-out phrase or pure courtesy, and at least one
 * clause is an opt-out phrase. "Stop, jangan hubungi saya lagi!" opts out; "jangan berhenti
 * belajar" and "stop kirim tugas jam 10 malam" do not (those go to the model or a human).
 */
function isOptOut(text: string): boolean {
  const clauses = normalizedClauses(text);
  let sawOptOut = false;
  for (const clause of clauses) {
    if (OPT_OUT_CLAUSE.test(clause)) {
      sawOptOut = true;
    } else if (!FILLER_CLAUSE.test(clause)) {
      return false;
    }
  }
  return sawOptOut;
}

const HUMAN_TARGET =
  "(?:a |an |the )?(?:human|real person|person|admin|staff|agent|live agent|live support|operator|representative|customer service|customer support|support agent|someone)";

/** Messages that are only a request for a human ("admin", "cs dong", "human please"). */
const HUMAN_ONLY = new RegExp(
  `^(?:${FILLER} )*(?:human|operator|staff|staf|cs|customer service|live agent|live support|representative|manusia|orang asli|manusia asli|petugas)(?: ${FILLER})*$`,
);

const HUMAN_PATTERNS: readonly RegExp[] = [
  new RegExp(
    `\\b(?:talk|speak|chat|connect|transfer|switch|hand\\s*over|escalate)\\s+(?:me\\s+)?(?:to|with)\\s+${HUMAN_TARGET}\\b`,
  ),
  /\b(?:need|want)\s+(?:a\s+|an\s+|to talk to\s+(?:a\s+)?|to speak (?:to|with)\s+(?:a\s+)?)?(?:human|real person|admin|staff|live agent|customer service|operator|representative)\b/,
  /\b(?:human|admin|staff|operator|live agent|customer service|real person)\s+(?:please|pls|plz)\b/,
  /\b(?:please|pls|plz)\s+(?:human|admin|staff|operator|customer service)\b/,
  /\b(?:bicara|ngobrol|komunikasi|tanya|chat|hubungi|hubungin|sambungkan|sambungin|alihkan|teruskan|panggil|minta|mau|ingin|butuh|perlu)\s+(?:(?:dengan|sama|ke|dgn|sm|dg)\s+)?(?:admin|staf|staff|cs|customer service|manusia|orang asli|petugas|operator|kak admin)\b/,
  /\b(?:tolong|mohon|minta)\s+(?:admin|cs|staf|staff|manusia|orang asli)\b/,
  /\b(?:admin|cs|staf|staff|manusia)\s+(?:dong|please|pls|plz|asli)\b/,
];

/**
 * Detects deterministic opt-out and human-takeover requests in Indonesian or English.
 *
 * Opt-out writes a suppression, so it is matched on the whole message only (see `isOptOut`) to
 * avoid false positives such as "jangan berhenti belajar". Human takeover is matched on request
 * phrases ("bicara dengan admin", "talk to a human"); a false positive only routes a conversation
 * to staff. Opt-out is evaluated first so suppression requests are never missed.
 */
export function detectControlIntent(text: string): ControlIntent {
  const normalized = normalizeControlText(text);
  if (normalized.length === 0) {
    return "none";
  }

  if (isOptOut(text)) {
    return "opt_out";
  }

  if (normalized === "admin" || HUMAN_ONLY.test(normalized)) {
    return "human";
  }
  for (const pattern of HUMAN_PATTERNS) {
    if (pattern.test(normalized)) {
      return "human";
    }
  }

  return "none";
}
