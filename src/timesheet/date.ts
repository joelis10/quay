export const WEEKDAY_SHORT = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;
export const WEEKDAY_LONG = [
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
  "Sunday",
] as const;
export const MONTH_SHORT = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;
export const MONTH_LONG = [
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
] as const;

const DAY_MS = 86_400_000;

type DateParts = { year: number; month: number; day: number };

export function parseIsoDate(value: string): DateParts | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) return null;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day };
}

function partsToUtc(parts: DateParts): number {
  return Date.UTC(parts.year, parts.month - 1, parts.day);
}

function utcToIso(ms: number): string {
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

/** Adds calendar days using UTC dates so daylight saving never shifts a day. */
export function addDays(date: string, days: number): string {
  const parts = parseIsoDate(date);
  if (!parts) return date;
  return utcToIso(partsToUtc(parts) + days * DAY_MS);
}

/** Monday = 0 through Sunday = 6. */
export function weekdayIndex(date: string): number {
  const parts = parseIsoDate(date);
  if (!parts) return 0;
  return (new Date(partsToUtc(parts)).getUTCDay() + 6) % 7;
}

export function isWeekend(date: string): boolean {
  return weekdayIndex(date) >= 5;
}

/** The Monday of the week containing `date`. */
export function weekStart(date: string): string {
  return addDays(date, -weekdayIndex(date));
}

/** Seven dates, Monday first. */
export function weekDates(date: string): string[] {
  const monday = weekStart(date);
  return Array.from({ length: 7 }, (_, index) => addDays(monday, index));
}

/** `Mon 14` */
export function formatDay(date: string): string {
  const parts = parseIsoDate(date);
  if (!parts) return date;
  return `${WEEKDAY_SHORT[weekdayIndex(date)] ?? ""} ${parts.day}`;
}

/** `Mon 14 Dec` */
export function formatDayOption(date: string): string {
  const parts = parseIsoDate(date);
  if (!parts) return date;
  return `${WEEKDAY_SHORT[weekdayIndex(date)] ?? ""} ${parts.day} ${MONTH_SHORT[parts.month - 1] ?? ""}`;
}

/** `Thursday 17 December` */
export function formatLongDay(date: string): string {
  const parts = parseIsoDate(date);
  if (!parts) return date;
  return `${WEEKDAY_LONG[weekdayIndex(date)] ?? ""} ${parts.day} ${MONTH_LONG[parts.month - 1] ?? ""}`;
}

/** `14 to 18 Dec 2026`, `30 Nov to 4 Dec 2026` or `29 Dec 2025 to 2 Jan 2026`. */
export function formatWeekRange(first: string, last: string): string {
  const a = parseIsoDate(first);
  const b = parseIsoDate(last);
  if (!a || !b) return `${first} to ${last}`;
  const monthA = MONTH_SHORT[a.month - 1] ?? "";
  const monthB = MONTH_SHORT[b.month - 1] ?? "";
  if (a.year === b.year && a.month === b.month) {
    return `${a.day} to ${b.day} ${monthA} ${a.year}`;
  }
  if (a.year === b.year) {
    return `${a.day} ${monthA} to ${b.day} ${monthB} ${a.year}`;
  }
  return `${a.day} ${monthA} ${a.year} to ${b.day} ${monthB} ${b.year}`;
}
