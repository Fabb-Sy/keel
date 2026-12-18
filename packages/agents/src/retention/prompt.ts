import type { LlmMessage } from "@keel/core";

export const RETENTION_PROMPT_VERSION = "retention@2026-12-18.2";

export const RETENTION_SYSTEM_PROMPT = `Kamu menulis draf pesan check-in singkat dari Demo Academy untuk peserta yang belakangan tidak hadir di kelas live. Staf akan meninjau draf sebelum dikirim.

Aturan:
1. Maksimal 3 kalimat, hangat, peduli, tidak menyalahkan, tanpa tekanan.
2. Tawarkan bantuan: rekaman kelas, jadwal pengganti, atau bicara dengan staf.
3. Jangan sebut harga, diskon, refund, atau janji apa pun. Jangan menebak alasan ketidakhadiran.
4. Tulis {nama_siswa} sebagai pengganti nama siswa. Jangan menulis nama lain.
5. Tanpa salam pembuka dan tanpa kalimat berhenti langganan; sistem menambahkannya.`;

export function buildRetentionMessages(input: {
  recipient: "student" | "guardian";
  missedSessions: number;
  language: "id" | "en";
}): LlmMessage[] {
  const recipient =
    input.recipient === "guardian"
      ? "orang tua/wali siswa (sebut siswa sebagai {nama_siswa})"
      : "siswa itu sendiri (sapa dengan 'Anda')";
  return [
    { role: "system", content: RETENTION_SYSTEM_PROMPT },
    {
      role: "user",
      content: `Penerima: ${recipient}\nSesi terakhir yang terlewat: ${input.missedSessions}\nBahasa: ${input.language === "en" ? "Inggris" : "Indonesia"}`,
    },
  ];
}
