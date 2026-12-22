const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTHS = [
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
const DAY_MS = 86_400_000;

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

export function localDateString(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function dateAtOffset(now: Date, days: number): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - days);
}

/** Today, Yesterday, then the previous five days as `Wed 16 Dec`. */
export function dayOptions(now: Date): { value: string; label: string }[] {
  const out: { value: string; label: string }[] = [];
  for (let offset = 0; offset <= 6; offset += 1) {
    const date = dateAtOffset(now, offset);
    const label =
      offset === 0
        ? "Today"
        : offset === 1
          ? "Yesterday"
          : `${WEEKDAYS[date.getDay()] ?? ""} ${date.getDate()} ${MONTHS[date.getMonth()] ?? ""}`;
    out.push({ value: localDateString(date), label });
  }
  return out;
}

/** Now minus the duration, rounded down to five minutes, clamped at 00:00. */
export function defaultStartMinutes(now: Date, durationSeconds: number): number {
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  const durationMinutes = Math.floor(durationSeconds / 60);
  const raw = nowMinutes - durationMinutes;
  return Math.max(0, Math.floor(raw / 5) * 5);
}

export function formatClock(minutes: number): string {
  const safe = Math.max(0, Math.trunc(minutes));
  return `${pad2(Math.floor(safe / 60))}:${pad2(safe % 60)}`;
}

export function parseClock(text: string): number | null {
  const match = /^(\d{2}):(\d{2})$/.exec(text.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (!Number.isFinite(hours) || !Number.isFinite(minutes)) return null;
  if (hours > 23 || minutes > 59) return null;
  return hours * 60 + minutes;
}

/**
 * When an entry began, read as a local wall clock time (worklog start times
 * are UTC-encoded wall clock values): `Today 13:15`, `Yesterday 09:40`,
 * `Wed 09:40`, `16 Dec` or `16 Dec 2025`.
 */
export function formatEntryWhen(started: number, now: Date): string {
  const date = new Date(started);
  if (Number.isNaN(date.getTime())) return "";
  const wallYear = date.getUTCFullYear();
  const wallMonth = date.getUTCMonth();
  const wallDay = date.getUTCDate();
  const time = `${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())}`;
  const todayUtc = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const wallUtc = Date.UTC(wallYear, wallMonth, wallDay);
  const days = Math.round((wallUtc - todayUtc) / DAY_MS);
  if (days === 0) return `Today ${time}`;
  if (days === -1) return `Yesterday ${time}`;
  const month = MONTHS[wallMonth] ?? "";
  if (days < 0 && days >= -6) return `${WEEKDAYS[date.getUTCDay()] ?? ""} ${time}`;
  if (wallYear === now.getFullYear()) return `${wallDay} ${month}`;
  return `${wallDay} ${month} ${wallYear}`;
}
