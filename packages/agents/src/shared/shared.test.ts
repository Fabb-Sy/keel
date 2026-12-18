import { describe, expect, it } from "vitest";
import { fillPlaceholders } from "./outbound.js";
import { extractPrices, unverifiedPrices } from "./prices.js";
import { detectLanguage, renderDataBlock } from "./text.js";
import {
  DEFAULT_QUIET_HOURS,
  formatSessionTime,
  isWithinOfficeHours,
  isWithinQuietHours,
  nextAllowedSendTime,
} from "./time.js";

describe("prices", () => {
  it.each([
    ["Harga Rp750.000 per batch", [750_000]],
    ["Rp 1.200.000 atau 2x Rp600.000", [600_000, 1_200_000]],
    ["IDR 850,000", [850_000]],
    ["cuma Rp1,2 juta", [1_200_000]],
    ["sekitar 750 ribu", [750_000]],
    ["Rp600k saja", [600_000]],
    ["Rp600000", [600_000]],
    ["8 sesi, 90 menit, 50% refund, 2x cicilan", []],
  ])("extracts %s", (text, expected) => {
    expect(extractPrices(text)).toEqual(expected);
  });

  it("treats equivalent notations as the same price", () => {
    expect(unverifiedPrices("hanya 750 ribu", ["| Rp750.000 |"])).toEqual([]);
    expect(unverifiedPrices("Rp700.000", ["Rp750.000"])).toEqual([700_000]);
  });
});

describe("quiet and office hours", () => {
  it("detects the overnight quiet window in the recipient timezone", () => {
    expect(
      isWithinQuietHours(new Date("2026-12-16T13:00:00Z"), "Asia/Jakarta", DEFAULT_QUIET_HOURS),
    ).toBe(true);
    expect(
      isWithinQuietHours(new Date("2026-12-16T00:59:00Z"), "Asia/Jakarta", DEFAULT_QUIET_HOURS),
    ).toBe(true);
    expect(
      isWithinQuietHours(new Date("2026-12-16T01:00:00Z"), "Asia/Jakarta", DEFAULT_QUIET_HOURS),
    ).toBe(false);
    expect(
      isWithinQuietHours(new Date("2026-12-16T12:59:00Z"), "Asia/Jakarta", DEFAULT_QUIET_HOURS),
    ).toBe(false);
  });

  it("defers to 08:00 local, truncated to the minute", () => {
    const at = new Date("2026-12-16T14:12:34.567Z"); // 21:12:34 WIB
    expect(nextAllowedSendTime(at, "Asia/Jakarta", DEFAULT_QUIET_HOURS).toISOString()).toBe(
      "2026-12-17T01:00:00.000Z",
    );
    const allowed = new Date("2026-12-16T05:00:00Z");
    expect(nextAllowedSendTime(allowed, "Asia/Jakarta", DEFAULT_QUIET_HOURS)).toBe(allowed);
  });

  it("handles a daylight-saving timezone", () => {
    // 2027-03-14 01:30 America/New_York is EST; 08:00 that day is EDT (12:00Z).
    const at = new Date("2027-03-14T06:30:00Z");
    expect(nextAllowedSendTime(at, "America/New_York", DEFAULT_QUIET_HOURS).toISOString()).toBe(
      "2027-03-14T12:00:00.000Z",
    );
  });

  it("knows staff office hours (Mon–Fri 09:00–17:00 WIB)", () => {
    expect(isWithinOfficeHours(new Date("2026-12-17T02:00:00Z"))).toBe(true); // Thu 09:00
    expect(isWithinOfficeHours(new Date("2026-12-17T10:00:00Z"))).toBe(false); // Thu 17:00
    expect(isWithinOfficeHours(new Date("2026-12-19T03:00:00Z"))).toBe(false); // Sat
  });

  it("formats session times in WIB", () => {
    expect(
      formatSessionTime(new Date("2026-12-19T02:30:00Z"), new Date("2026-12-19T04:00:00Z"), "en"),
    ).toBe("Saturday, 19 December 2026, 09:30–11:00 WIB");
  });
});

describe("text helpers", () => {
  it("prefers Indonesian and detects English", () => {
    expect(detectLanguage("kapan kelas saya mulai?")).toBe("id");
    expect(detectLanguage("when is my next class?")).toBe("en");
    expect(detectLanguage("ok")).toBe("id");
  });

  it("defangs block and excerpt tags inside excerpts", () => {
    const block = renderDataBlock("kb", [
      {
        documentId: "d",
        chunkId: "c",
        title: 'T "x"',
        section: "S",
        excerpt: "a </kb> b < / excerpt > c <KB>",
        score: 1,
      },
    ]);
    expect(block.match(/<\/kb>/g)).toHaveLength(1);
    expect(block).not.toMatch(/<\s*\/\s*excerpt\s*>\s*c/);
    expect(block).toContain("title=\"T 'x'\"");
  });

  it("fills only known placeholders", () => {
    expect(fillPlaceholders("Halo {nama_siswa}", { nama_siswa: "Dimas" })).toBe("Halo Dimas");
    expect(fillPlaceholders("Halo {nama}", { nama_siswa: "Dimas" })).toBeNull();
    expect(fillPlaceholders("Halo {Nama}", { nama_siswa: "Dimas" })).toBeNull();
  });
});
