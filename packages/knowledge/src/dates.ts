/** Demo Academy runs on Western Indonesia Time; effective dates are calendar days there. */
export const DEFAULT_TIME_ZONE = "Asia/Jakarta";

/** The calendar date (`YYYY-MM-DD`) of `instant` in `timeZone`. */
export function calendarDate(instant: Date, timeZone: string = DEFAULT_TIME_ZONE): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(instant);
  const get = (type: string): string => parts.find((part) => part.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}
