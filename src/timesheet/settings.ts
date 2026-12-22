import { weekdayIndex } from "./date";

/** Stored in the SQLite ui kv through useUiState. */
export const WORKING_DAYS_KEY = "timesheetWorkingDays";
export const ROUNDING_KEY = "timesheetRoundingMinutes";

export const DEFAULT_WORKING_DAYS: number[] = [0, 1, 2, 3, 4];
export const ROUNDING_OPTIONS = [5, 15, 0] as const;
export type RoundingMinutes = (typeof ROUNDING_OPTIONS)[number];
export const DEFAULT_ROUNDING: RoundingMinutes = 5;

export function normaliseWorkingDays(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [...DEFAULT_WORKING_DAYS];
  const days = new Set<number>();
  for (const value of raw) {
    if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 6) {
      days.add(value);
    }
  }
  if (days.size === 0) return [...DEFAULT_WORKING_DAYS];
  return [...days].sort((a, b) => a - b);
}

export function normaliseRounding(raw: unknown): RoundingMinutes {
  return raw === 0 || raw === 5 || raw === 15 ? raw : DEFAULT_ROUNDING;
}

export function isWorkingDay(workingDays: number[], date: string): boolean {
  return workingDays.includes(weekdayIndex(date));
}

export function effectiveTarget(
  dayTargetSeconds: number,
  workingDays: number[],
  date: string,
): number {
  return isWorkingDay(workingDays, date) ? dayTargetSeconds : 0;
}

export function roundDurationSeconds(seconds: number, rounding: RoundingMinutes): number {
  if (rounding === 0) return seconds;
  const step = rounding * 60;
  const rounded = Math.round(seconds / step) * step;
  return Math.min(86_400, Math.max(step, rounded));
}

export function roundingHint(rounding: RoundingMinutes): string | null {
  if (rounding === 0) return null;
  return `Rounds to the nearest ${rounding} minutes`;
}
