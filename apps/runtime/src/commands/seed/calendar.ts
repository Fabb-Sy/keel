import type { Weekday } from "./config.js";

/** Asia/Jakarta (WIB) is UTC+7 all year; Indonesia has no daylight saving time. */
const WIB_OFFSET_MINUTES = 7 * 60;
const DAY_MS = 86_400_000;
const WEEKDAYS: readonly Weekday[] = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
];

/** Calendar dates are `YYYY-MM-DD` strings, handled as UTC midnight to avoid local time zones. */
export function parseDate(date: string): number {
  const ms = Date.parse(`${date}T00:00:00Z`);
  if (Number.isNaN(ms) || formatDate(ms) !== date) throw new Error(`invalid date: ${date}`);
  return ms;
}

export function formatDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function addDays(date: string, days: number): string {
  return formatDate(parseDate(date) + days * DAY_MS);
}

export function weekdayOf(date: string): Weekday {
  return WEEKDAYS[new Date(parseDate(date)).getUTCDay()] as Weekday;
}

/** A WIB wall-clock time on a calendar date, as an absolute instant. */
export function wibInstant(date: string, hhmm: string): Date {
  const [hours, minutes] = hhmm.split(":").map(Number);
  return new Date(
    parseDate(date) + ((hours ?? 0) * 60 + (minutes ?? 0) - WIB_OFFSET_MINUTES) * 60_000,
  );
}

/**
 * Class days around a reference date: `before` matching days strictly before it (oldest first),
 * then `after` matching days from the reference date onwards.
 */
export function classDays(
  referenceDate: string,
  days: readonly Weekday[],
  before: number,
  after: number,
): string[] {
  const wanted = new Set(days);
  const past: string[] = [];
  for (let offset = -1; past.length < before; offset--) {
    const date = addDays(referenceDate, offset);
    if (wanted.has(weekdayOf(date))) past.unshift(date);
  }
  const future: string[] = [];
  for (let offset = 0; future.length < after; offset++) {
    const date = addDays(referenceDate, offset);
    if (wanted.has(weekdayOf(date))) future.push(date);
  }
  return [...past, ...future];
}

/** Birth date for someone exactly `age` years old on `referenceDate`, `daysPastBirthday` (1-364) after their birthday. */
export function birthDateFor(referenceDate: string, age: number, daysPastBirthday: number): string {
  const ref = new Date(parseDate(referenceDate));
  const birthday = Date.UTC(ref.getUTCFullYear() - age, ref.getUTCMonth(), ref.getUTCDate());
  return formatDate(birthday - daysPastBirthday * DAY_MS);
}

/** Whole years between a birth date and a reference date. */
export function ageOn(birthDate: string, referenceDate: string): number {
  const birth = new Date(parseDate(birthDate));
  const ref = new Date(parseDate(referenceDate));
  let age = ref.getUTCFullYear() - birth.getUTCFullYear();
  const beforeBirthday =
    ref.getUTCMonth() < birth.getUTCMonth() ||
    (ref.getUTCMonth() === birth.getUTCMonth() && ref.getUTCDate() < birth.getUTCDate());
  if (beforeBirthday) age -= 1;
  return age;
}
