import { describe, expect, it } from "vitest";
import type { SpaceSummary, TempoWeek } from "../bindings";
import {
  dayFor,
  formatDuration,
  formatTimeRange,
  hoursValue,
  localDate,
  spaceColourForKey,
  weekdayLabel,
} from "./format";

describe("formatDuration", () => {
  it("formats minutes and hours", () => {
    expect(formatDuration(0)).toBe("0m");
    expect(formatDuration(45 * 60)).toBe("45m");
    expect(formatDuration(7 * 3600)).toBe("7h");
    expect(formatDuration(7.5 * 3600)).toBe("7h 30m");
    expect(formatDuration(11 * 3600 + 5 * 60)).toBe("11h 05m");
  });

  it("clamps negatives and ignores partial minutes", () => {
    expect(formatDuration(-120)).toBe("0m");
    expect(formatDuration(119)).toBe("1m");
  });
});

describe("localDate", () => {
  it("uses local calendar getters and zero-pads", () => {
    expect(localDate(new Date(2026, 0, 5, 23, 59))).toBe("2026-01-05");
    expect(localDate(new Date(2026, 11, 18, 0, 1))).toBe("2026-12-18");
  });
});

describe("formatTimeRange", () => {
  it("reads wall-clock starts with UTC getters and adds the duration", () => {
    expect(formatTimeRange(Date.UTC(2026, 11, 18, 8, 30), 105 * 60)).toBe("08:30-10:15");
    expect(formatTimeRange(Date.UTC(2026, 11, 18, 11, 0), 100 * 60)).toBe("11:00-12:40");
    expect(formatTimeRange(Date.UTC(2026, 11, 18, 23, 30), 120 * 60)).toBe("23:30-01:30");
  });
});

describe("week helpers", () => {
  const space = (key: string, colour: string): SpaceSummary => ({
    space: { id: key, key, name: key },
    source: "logo" as const,
    colour,
  });

  it("finds a day by date and labels weekdays Monday first", () => {
    const week: TempoWeek = {
      days: [
        { date: "2026-12-14", loggedSeconds: 0, targetSeconds: 27000, entries: [] },
        { date: "2026-12-15", loggedSeconds: 0, targetSeconds: 27000, entries: [] },
      ],
      loggedSeconds: 0,
      targetSeconds: 54000,
    };
    expect(dayFor(week, "2026-12-15")?.date).toBe("2026-12-15");
    expect(dayFor(week, "2026-12-20")).toBeUndefined();
    expect([0, 1, 2, 3, 4, 5, 6].map(weekdayLabel)).toEqual([
      "Mon",
      "Tue",
      "Wed",
      "Thu",
      "Fri",
      "Sat",
      "Sun",
    ]);
  });

  it("matches a key's Space colour and converts hours for Settings", () => {
    const spaces = [space("HAL", "#e4572e"), space("BRT", "#2e7dbd")];
    expect(spaceColourForKey("HAL-479", spaces)).toBe("#e4572e");
    expect(spaceColourForKey("INT-12", spaces)).toBeUndefined();
    expect(spaceColourForKey(null, spaces)).toBeUndefined();
    expect(hoursValue(27000)).toBe("7.5");
    expect(hoursValue(28800)).toBe("8");
    expect(hoursValue(0)).toBe("0");
  });
});
