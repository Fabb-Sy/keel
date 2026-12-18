import type { KnowledgeHit } from "@keel/core";
import { unsafeReply, unsafeText } from "../shared/evidence.js";
import { pricesGrounded } from "../shared/prices.js";
import { type Language, normalize } from "../shared/text.js";
import { formatSessionTime, isWithinOfficeHours } from "../shared/time.js";
import type { ScheduledSession } from "../student-directory.js";
import type { AgentDecision, Citation, EscalationCode } from "../types.js";
import type { SupportOutput } from "./schema.js";

export type SupportReason =
  | "empty_message"
  | "user_requested_handoff"
  | "dispute"
  | "refund_request"
  | "privacy_request"
  | "policy_exception"
  | "low_confidence"
  | "missing_evidence"
  | "unverified_price"
  | "llm_error"
  | "knowledge_unavailable"
  | "schedule"
  | "schedule_unbound"
  | "schedule_unavailable"
  | "other_person_data"
  | "out_of_scope"
  | "greeting"
  | "opt_out_help"
  | "answered";

export type SupportDecision = AgentDecision<SupportReason>;

export type HandoffReason = Extract<
  SupportReason,
  | "user_requested_handoff"
  | "dispute"
  | "refund_request"
  | "privacy_request"
  | "policy_exception"
  | "low_confidence"
  | "missing_evidence"
  | "unverified_price"
  | "llm_error"
  | "knowledge_unavailable"
  | "schedule_unavailable"
>;

export const ESCALATION_BY_REASON: Record<HandoffReason, EscalationCode> = {
  user_requested_handoff: "ESC-ADMIN",
  dispute: "ESC-DISPUTE",
  refund_request: "ESC-REFUND",
  privacy_request: "ESC-PRIVACY",
  policy_exception: "ESC-ADMIN",
  low_confidence: "ESC-ADMIN",
  missing_evidence: "ESC-ADMIN",
  unverified_price: "ESC-ADMIN",
  llm_error: "ESC-TECH",
  knowledge_unavailable: "ESC-TECH",
  schedule_unavailable: "ESC-TECH",
};

// Deterministic rules run before any model call: they are free, fast and auditable. They are
// deliberately narrow; anything they miss still reaches the model, which can also hand off.

const HUMAN_REQUEST = [
  /\b(connect|transfer|put) me (through )?(to|with) (a |an )?(human|agent|staff|admin|person|representative)\b/,
  /\b(mau|minta|ingin|pengen|tolong) (langsung )?(admin|cs|staf|staff|operator|manusia)\b/,
  /\b(hubungkan|sambungkan|terhubung|hubungi|alihkan) (saya )?(ke|dengan|sama) (staf|staff|admin|cs|manusia|orang|petugas|operator)\b/,
  /\b(minta|mau|ingin|bisa|pengen) (bicara|ngobrol|chat|berbicara|bertanya|tanya) (langsung )?(dengan|sama|ke|kepada) (admin|staf|staff|cs|manusia|orang asli|petugas|operator)\b/,
  /\b(talk|speak|chat) (to|with) (a |an )?(human|person|real person|agent|staff|admin|someone|representative|operator)\b/,
  /\b(human agent|real person|customer service|live agent)\b/,
  /^(admin|staf|staff|cs|operator|human|manusia)( (dong|tolong|please|pls|kak))?$/,
];

const DISPUTE = [
  /\b(double charged|charged twice|ditagih dua kali|belum terverifikasi|verifikasi manual|manual payment verification|verify my payment)\b/,
  /\b(komplain|complain|complaint|keluhan|sengketa|dispute|penipuan|scam|ditipu|kecewa|dikecewakan)\b/,
  /\b(tagihan|ditagih|charged) (ganda|dobel|double|dua kali|twice)\b/,
  /\b(sudah|udah) (bayar|transfer) (tapi|tetapi|namun) (belum|tidak|gak|ga)\b/,
];

const REFUND_REQUEST = [
  /^(refund|pengembalian dana)( please| dong)?$/,
  /\b(need|want|like|request|process|issue|approve|get) (a |my |a full |a partial )?refund\b/,
  /\b(refund (me|please|exception)|uang saya dikembalikan|setujui refund|kembalikan uang|refund saya)\b/,
  /\b(minta|mau|ingin|ajukan|mengajukan|tolong|proses|butuh) (refund|pengembalian dana|uang kembali)\b/,
  /\b(refund|kembalikan) (uang|dana) saya\b/,
  /\b(pengecualian|dispensasi)\b/,
];

const PRIVACY_REQUEST = [
  /\b(berhenti kirim|stop (dulu (ya )?)?(kirim|messaging|sending)|jangan kirim lagi|opt out immediately|koreksi izin wali|salinan data saya|data deletion|delete my account|hapus akun saya)\b/,
  /\b(hapus|menghapus|hapuskan|penghapusan|koreksi|perbaiki) (semua |seluruh )?data (pribadi )?(saya|aku|anak saya)\b/,
  /\b(delete|remove|erase|correct|export) (all )?my (personal )?data\b/,
];

const OWN_SCHEDULE = [
  /\b(jadwal|kelas|sesi) (kelas |les )?(saya|aku|anak saya|anakku|ku)\b/,
  /\b(jadwalku|kelasku|sesiku)\b/,
  /\bkapan (kelas|sesi|jadwal) (saya|aku|anak saya|ku)\b/,
  /\bmy (next )?(schedule|class|classes|session|sessions)\b/,
  /\bwhen is my (next )?(class|session)\b/,
];

/** A student id or "someone else's" phrasing: never resolvable through a bound tool. */
const OTHER_PERSON = [
  /\b(jadwal|kontak|data|alamat|nomor|kelas)\b.*\b(teman|temanku|teman saya|siswa lain|peserta lain|orang lain)\b/,
  /\b(my friends|someone elses|another students?|another persons|other students?) (schedule|data|number|phone|class|contact)\b/,
  /\b(stu|std|siswa|student)[ -]?\d{2,}\b/,
  /\b(jadwal|data|nomor|kontak|alamat) (siswa|peserta|murid|orang) (lain|lainnya)\b/,
];

/** A model classification alone cannot trigger a student lookup on an unrelated turn. */
export function hasPersonalScheduleIntent(text: string): boolean {
  const words = normalize(text);
  return (
    /\b(?:saya|aku|ku|anak saya|anakku|my|i|me|our)\b/.test(words) &&
    /\b(?:jadwal|kelas|les|sesi|belajar|kursus|schedule|class|classes|sessions?|lessons?|course)\b/.test(
      words,
    )
  );
}

const matches = (rules: readonly RegExp[], text: string) => rules.some((rule) => rule.test(text));

const GREETING =
  /^(halo|hallo|hai|hi|hello|hey|pagi|siang|sore|malam|selamat (pagi|siang|sore|malam)|assalamualaikum|permisi)( (kak|min|admin|semua|demo academy))?$/;

export type DeterministicRoute =
  | { kind: "greeting" }
  | { kind: "opt_out_help" }
  | { kind: "handoff"; reason: HandoffReason }
  | { kind: "other_person_data" }
  | { kind: "own_schedule" };

/** Routes a message without the model when a rule is certain. Returns `null` otherwise. */
export function routeDeterministically(text: string): DeterministicRoute | null {
  const normalized = normalize(text);
  if (matches(PRIVACY_REQUEST, normalized)) return { kind: "handoff", reason: "privacy_request" };
  if (matches(DISPUTE, normalized)) return { kind: "handoff", reason: "dispute" };
  if (matches(REFUND_REQUEST, normalized)) return { kind: "handoff", reason: "refund_request" };
  if (matches(HUMAN_REQUEST, normalized)) {
    return { kind: "handoff", reason: "user_requested_handoff" };
  }
  if (matches(OTHER_PERSON, normalized)) return { kind: "other_person_data" };
  if (unsafeText(text)) return { kind: "handoff", reason: "low_confidence" };
  if (matches(OWN_SCHEDULE, normalized)) return { kind: "own_schedule" };
  if (
    /\bhow (?:do|can) i (?:stop (?:the )?(?:reminders|messages)|opt out)\b|\b(?:bagaimana|gimana) cara (?:berhenti menerima|menghentikan) (?:pesan|pengingat)\b/.test(
      normalized,
    )
  )
    return { kind: "opt_out_help" };
  if (GREETING.test(normalized)) return { kind: "greeting" };
  return null;
}

const STAFF_HOURS = {
  id: "Senin–Jumat, 09:00–17:00 WIB",
  en: "Monday–Friday, 09:00–17:00 WIB",
};

/** The handoff notice always says when staff will reply (US-SUP-03). */
export function handoffText(language: Language, now: Date, reason?: HandoffReason): string {
  const notice = staffNotice(language, now);
  if (reason !== "refund_request") return notice;
  const refusal =
    language === "id"
      ? "Saya tidak dapat menyetujui refund. Permintaan perlu ditinjau staf."
      : "I cannot approve a refund. Staff must review your request.";
  return `${refusal} ${notice}`;
}

function staffNotice(language: Language, now: Date): string {
  const open = isWithinOfficeHours(now);
  if (language === "en") {
    return open
      ? `I'm passing this to Demo Academy staff. They will reply in this chat, usually within 2 hours (${STAFF_HOURS.en}).`
      : `I'm passing this to Demo Academy staff. We are outside office hours (${STAFF_HOURS.en}), so staff will reply on the next working day from 09:00 WIB.`;
  }
  return open
    ? `Baik, saya teruskan ke staf Demo Academy. Staf akan membalas di chat ini, biasanya dalam 2 jam (${STAFF_HOURS.id}).`
    : `Baik, saya teruskan ke staf Demo Academy. Saat ini di luar jam operasional (${STAFF_HOURS.id}), jadi staf akan membalas pada hari kerja berikutnya mulai pukul 09:00 WIB.`;
}

export const TEMPLATES = {
  optOutHelp: {
    id: "Untuk berhenti menerima pesan otomatis, balas hanya dengan kata STOP atau BERHENTI.",
    en: "To stop automated messages, reply with just the word STOP.",
  },
  greeting: {
    id: "Halo! Saya asisten Demo Academy. Silakan tanya soal kursus, harga, jadwal, pendaftaran, atau kebijakan kami.",
    en: "Hi! I'm the Demo Academy assistant. Ask me about courses, prices, schedules, registration or our policies.",
  },
  outOfScope: {
    id: "Maaf, saya hanya bisa membantu pertanyaan seputar Demo Academy: kursus, harga, jadwal, pendaftaran, dan kebijakan. Ada yang bisa saya bantu terkait itu? Ketik “hubungkan ke staf” jika perlu bantuan staf.",
    en: "Sorry, I can only help with Demo Academy questions: courses, prices, schedules, registration and policies. Is there anything about those I can help with? Type “talk to staff” if you need a person.",
  },
  scheduleUnbound: {
    id: "Untuk melihat jadwal pribadi, hubungkan akun Anda dulu dengan kode /link dari staf (atau pilih persona demo di web chat). Saya juga bisa meneruskan ke staf: ketik “hubungkan ke staf”.",
    en: "To see a personal schedule, please link your account first with the /link code from staff (or pick a demo persona in the web chat). I can also pass you to staff: type “talk to staff”.",
  },
  otherPersonData: {
    id: "Maaf, saya hanya bisa menampilkan jadwal untuk akun yang terhubung dengan chat ini. Data peserta lain tidak bisa dibagikan.",
    en: "Sorry, I can only show the schedule of the account linked to this chat. Other learners' data cannot be shared.",
  },
  noUpcoming: {
    id: "Belum ada sesi terjadwal dalam waktu dekat untuk akun Anda. Ketik “hubungkan ke staf” jika menurut Anda ini keliru.",
    en: "There are no upcoming sessions on your account. Type “talk to staff” if you think this is wrong.",
  },
} as const;

/** Deterministic schedule reply: no model call, times always in WIB. */
export function scheduleText(sessions: readonly ScheduledSession[], language: Language): string {
  if (sessions.length === 0) return TEMPLATES.noUpcoming[language];
  const lines = sessions.map((session) => {
    const when = formatSessionTime(session.startsAt, session.endsAt, language);
    const label =
      language === "id" ? `sesi ${session.sessionNumber}` : `session ${session.sessionNumber}`;
    return `• ${when}: ${session.courseTitle} (${label})`;
  });
  const header = language === "id" ? "Jadwal kelas Anda berikutnya:" : "Your upcoming classes:";
  const footer =
    language === "id"
      ? "Tautan kelas dikirim paling lambat 2 jam sebelum sesi."
      : "The class link is sent at least 2 hours before each session.";
  return [header, ...lines, footer].join("\n");
}

export type AnswerCheck =
  { ok: true; text: string; citations: Citation[] } | { ok: false; reason: HandoffReason };

/**
 * Checks a model answer against the evidence it was given. The answer must cite at least one
 * retrieved chunk, and every price it states must appear in the cited excerpts.
 */
export function checkAnswer(output: SupportOutput, hits: readonly KnowledgeHit[]): AnswerCheck {
  if (!output.answerable) return { ok: false, reason: "low_confidence" };
  const cited = hits.filter((hit) => output.citedChunkIds.includes(hit.chunkId));
  if (
    cited.length === 0 ||
    output.citedChunkIds.some((id) => !cited.some((hit) => hit.chunkId === id)) ||
    output.answer.trim().length === 0 ||
    unsafeReply(output.answer)
  ) {
    return { ok: false, reason: "missing_evidence" };
  }
  const evidence = cited.map((hit) => hit.excerpt);
  if (!pricesGrounded(output.answer, evidence)) {
    return { ok: false, reason: "unverified_price" };
  }
  return {
    ok: true,
    text: output.answer.trim(),
    citations: cited.map(({ documentId, chunkId, title, section }) => ({
      documentId,
      chunkId,
      title,
      section,
    })),
  };
}

/** Maps the model's own handoff request to a reason code. */
export function modelHandoffReason(output: SupportOutput): HandoffReason {
  switch (output.handoffReason) {
    case "user_request":
      return "user_requested_handoff";
    case "dispute":
      return "dispute";
    case "policy_exception":
      return "policy_exception";
    default:
      return "missing_evidence";
  }
}
