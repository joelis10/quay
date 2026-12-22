import type { SpaceSummary, TempoDay, TempoWeek } from "../bindings";

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** Local calendar date as `YYYY-MM-DD`. */
export function localDate(date: Date = new Date()): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/** Durations as `5h 45m`, `45m`, `0m`, `7h`. */
export function formatDuration(seconds: number): string {
  const totalMinutes = Math.max(0, Math.floor(seconds / 60));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return `${minutes}m`;
  if (minutes === 0) return `${hours}h`;
  return `${hours}h ${pad2(minutes)}m`;
}

/**
 * Worklog starts arrive as local wall-clock time encoded as epoch ms, so read
 * them with UTC getters rather than the machine's time zone.
 */
function wallClockTime(epochMs: number): string {
  const date = new Date(epochMs);
  return `${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())}`;
}

export function formatTimeRange(started: number, durationSeconds: number): string {
  const end = started + Math.max(0, durationSeconds) * 1000;
  return `${wallClockTime(started)}-${wallClockTime(end)}`;
}

export function weekdayLabel(index: number): string {
  return WEEKDAYS[index] ?? "";
}

export function dayFor(week: TempoWeek, date: string): TempoDay | undefined {
  return week.days.find((day) => day.date === date);
}

/** Space colour for a numeric-suffixed Jira key such as `HAL-479`. */
export function spaceColourForKey(
  key: string | null | undefined,
  spaces: SpaceSummary[],
): string | undefined {
  if (!key) return undefined;
  const prefix = key.split("-")[0];
  if (!prefix) return undefined;
  return spaces.find((summary) => summary.space.key === prefix)?.colour;
}

/** Hours for the Settings target field, without trailing zeros. */
export function hoursValue(seconds: number): string {
  return String(Math.round((seconds / 3600) * 100) / 100);
}
