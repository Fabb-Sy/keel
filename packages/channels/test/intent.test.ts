import { describe, expect, it } from "vitest";
import { detectControlIntent, normalizeControlText } from "../src/index.js";

describe("detectControlIntent", () => {
  it("normalizes case, punctuation, apostrophes, and whitespace", () => {
    expect(normalizeControlText("  STOP!!!  ")).toBe("stop");
    expect(normalizeControlText("Don't message me, please.")).toBe("dont message me please");
    expect(normalizeControlText("Bicara dengan Admin?")).toBe("bicara dengan admin");
  });

  it.each([
    "stop",
    "STOP!!!",
    "  Berhenti. ",
    "berhenti dong",
    "Tolong berhenti kirim pesan ya",
    "berhenti berlangganan",
    "unsubscribe",
    "Please unsubscribe me",
    "I want to opt-out",
    "opt out",
    "Jangan hubungi saya lagi!",
    "ga mau dihubungi lagi",
    "Please stop messaging me",
    "Don't contact me anymore",
    "hapus nomor saya",
    "remove me",
    "Stop, jangan hubungi saya lagi!",
    "UNSUBSCRIBE 🙏",
    "ok, berhenti aja. makasih",
    "saya tidak mau menerima pesan lagi",
  ])("detects opt_out for: %s", (input) => {
    expect(detectControlIntent(input)).toBe("opt_out");
  });

  it.each([
    "admin",
    "human",
    "bicara dengan admin",
    "Saya mau bicara dengan admin!",
    "Tolong sambungkan ke CS ya",
    "hubungi admin dong",
    "mau chat sama orang asli",
    "bukan bot, minta staf",
    "talk to a human",
    "Can I speak with a real person?",
    "Connect me to customer service",
    "live agent please",
    "I need to talk to staff",
  ])("detects human takeover for: %s", (input) => {
    expect(detectControlIntent(input)).toBe("human");
  });

  it.each([
    "",
    "   ",
    "Halo, kapan jadwal kelas Python?",
    "Berapa biaya kursus Data Science di Demo Academy?",
    "I bought a stopwatch for my exam practice.",
    "This nonstop study schedule is intense!",
    "What is the curriculum for web development?",
    "Terima kasih infonya kak!",
  ])("returns none for regular messages: %s", (input) => {
    expect(detectControlIntent(input)).toBe("none");
  });

  it.each([
    "jangan berhenti belajar",
    "Jangan berhenti belajar ya kak!",
    "jangan berhenti chat aku ya",
    "kenapa kalian berhenti kirim materi?",
    "stop kirim tugas jam 10 malam dong",
    "jangan kirim tugas dulu ya",
    "Saya tidak mau dihubungi jam 10 malam",
    "hapus saya dari kelas Python, pindah ke Java",
    "Don't send the certificate to my old email",
    "never send cash, pay by transfer?",
    "how do I unsubscribe from the newsletter",
    "can I opt out of the quiz?",
    "Stop! I have a question about the Python class",
    "The bus stop is near the campus?",
  ])("does not opt out on embedded keywords: %s", (input) => {
    expect(detectControlIntent(input)).not.toBe("opt_out");
  });

  it.each([
    "the customer service told me to pay",
    "is this a real person or a bot?",
    "my admin password does not work",
  ])("does not request a human for: %s", (input) => {
    expect(detectControlIntent(input)).toBe("none");
  });

  it("prioritizes opt_out over human when both signals appear", () => {
    expect(detectControlIntent("Stop kirim pesan, jangan hubungi saya, admin!")).toBe("opt_out");
  });
});
