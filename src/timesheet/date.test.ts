import { describe, expect, it } from "vitest";
import {
  addDays,
  formatDay,
  formatDayOption,
  formatLongDay,
  formatWeekRange,
  weekDates,
  weekStart,
  weekdayIndex,
} from "./date";

describe("timesheet date helpers", () => {
  it("does calendar arithmetic without timezone shifts", () => {
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
    expect(addDays("2028-03-01", -1)).toBe("2028-02-29");
    expect(weekdayIndex("2026-12-14")).toBe(0);
    expect(weekdayIndex("2026-12-20")).toBe(6);
    expect(weekStart("2026-12-17")).toBe("2026-12-14");
    expect(weekStart("2026-12-20")).toBe("2026-12-14");
    expect(weekDates("2026-12-17")).toEqual([
      "2026-12-14",
      "2026-12-15",
      "2026-12-16",
      "2026-12-17",
      "2026-12-18",
      "2026-12-19",
      "2026-12-20",
    ]);
  });

  it("formats days and week ranges with 'to', no dashes or arrows", () => {
    expect(formatDay("2026-12-14")).toBe("Mon 14");
    expect(formatDayOption("2026-12-14")).toBe("Mon 14 Dec");
    expect(formatLongDay("2026-12-17")).toBe("Thursday 17 December");
    expect(formatWeekRange("2026-12-14", "2026-12-18")).toBe("14 to 18 Dec 2026");
    expect(formatWeekRange("2026-11-30", "2026-12-04")).toBe("30 Nov to 4 Dec 2026");
    expect(formatWeekRange("2025-12-29", "2026-01-02")).toBe(
      "29 Dec 2025 to 2 Jan 2026",
    );
    for (const text of [
      formatWeekRange("2026-12-14", "2026-12-18"),
      formatWeekRange("2026-11-30", "2026-12-04"),
      formatWeekRange("2025-12-29", "2026-01-02"),
    ]) {
      expect(text).not.toMatch(/[–—→]/);
    }
  });
});
