/** Demo Academy staff timezone (WIB, UTC+7, no daylight saving). */
export const STAFF_TIMEZONE = "Asia/Jakarta";

/** Local wall-clock window, `HH:MM` 24-hour. `start > end` means the window crosses midnight. */
export interface DailyWindow {
  start: string;
  end: string;
}

/** Default proactive quiet hours (`RETENTION_QUIET_HOURS`, KB "Jam Tenang"). */
export const DEFAULT_QUIET_HOURS: DailyWindow = { start: "20:00", end: "08:00" };

/** Staff office hours, Monday to Friday. */
export const OFFICE_HOURS: DailyWindow = { start: "09:00", end: "17:00" };

const MINUTE_MS = 60_000;
const DAY_MINUTES = 24 * 60;
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** 0 = Sunday. */
  weekday: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      weekday: "short",
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

export function isValidTimeZone(timeZone: string): boolean {
  try {
    formatterFor(timeZone);
    return true;
  } catch {
    return false;
  }
}

export function localParts(date: Date, timeZone: string): LocalParts {
  const parts: Record<string, string> = {};
  for (const part of formatterFor(timeZone).formatToParts(date)) parts[part.type] = part.value;
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
    weekday: WEEKDAYS.indexOf(parts.weekday ?? ""),
  };
}

function parseClock(value: string): number {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (match === null) throw new Error(`invalid HH:MM time "${value}"`);
  return Number(match[1]) * 60 + Number(match[2]);
}

function minutesOfDay(parts: LocalParts): number {
  return parts.hour * 60 + parts.minute;
}

function inWindow(minutes: number, window: DailyWindow): boolean {
  const start = parseClock(window.start);
  const end = parseClock(window.end);
  if (start === end) return false;
  return start < end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
}

/** Offset of `timeZone` from UTC at `date`, in minutes (WIB is +420). */
function offsetMinutes(date: Date, timeZone: string): number {
  const p = localParts(date, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((asUtc - Math.floor(date.getTime() / 1000) * 1000) / MINUTE_MS);
}

export function isWithinQuietHours(now: Date, timeZone: string, quiet: DailyWindow): boolean {
  return inWindow(minutesOfDay(localParts(now, timeZone)), quiet);
}

/**
 * The earliest instant at or after `now` that is outside quiet hours in the recipient's timezone.
 * Returns `now` itself when sending is allowed right away.
 */
export function nextAllowedSendTime(now: Date, timeZone: string, quiet: DailyWindow): Date {
  const parts = localParts(now, timeZone);
  const current = minutesOfDay(parts);
  if (!inWindow(current, quiet)) return now;
  const delta = (parseClock(quiet.end) - current + DAY_MINUTES) % DAY_MINUTES;
  const startOfMinute = now.getTime() - parts.second * 1000 - now.getUTCMilliseconds();
  let candidate = new Date(startOfMinute + delta * MINUTE_MS);
  // A daylight-saving change between now and the candidate shifts local time; correct for it.
  const drift = offsetMinutes(now, timeZone) - offsetMinutes(candidate, timeZone);
  if (drift !== 0) candidate = new Date(candidate.getTime() + drift * MINUTE_MS);
  return candidate;
}

/** Monday to Friday, 09:00 to 17:00 WIB. National holidays are not modelled in the pilot. */
export function isWithinOfficeHours(now: Date): boolean {
  const parts = localParts(now, STAFF_TIMEZONE);
  if (parts.weekday === 0 || parts.weekday === 6) return false;
  return inWindow(minutesOfDay(parts), OFFICE_HOURS);
}

const ID_DAYS = ["Minggu", "Senin", "Selasa", "Rabu", "Kamis", "Jumat", "Sabtu"];
const EN_DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const ID_MONTHS = [
  "Januari",
  "Februari",
  "Maret",
  "April",
  "Mei",
  "Juni",
  "Juli",
  "Agustus",
  "September",
  "Oktober",
  "November",
  "Desember",
];
const EN_MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** `Senin, 21 Desember 2026, 19:00–20:30 WIB` (always in WIB, as the KB requires). */
export function formatSessionTime(startsAt: Date, endsAt: Date, language: "id" | "en"): string {
  const start = localParts(startsAt, STAFF_TIMEZONE);
  const end = localParts(endsAt, STAFF_TIMEZONE);
  const days = language === "id" ? ID_DAYS : EN_DAYS;
  const months = language === "id" ? ID_MONTHS : EN_MONTHS;
  const date = `${days[start.weekday]}, ${start.day} ${months[start.month - 1]} ${start.year}`;
  return `${date}, ${pad(start.hour)}:${pad(start.minute)}–${pad(end.hour)}:${pad(end.minute)} WIB`;
}
