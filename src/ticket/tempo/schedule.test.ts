import { describe, expect, it } from "vitest";
import {
  dayOptions,
  defaultStartMinutes,
  formatClock,
  formatEntryWhen,
  parseClock,
} from "./schedule";

describe("dayOptions", () => {
  it("lists Today, Yesterday and the previous five local days", () => {
    const now = new Date(2026, 11, 18, 16, 10);
    const options = dayOptions(now);
    expect(options.map((o) => o.label)).toEqual([
      "Today",
      "Yesterday",
      "Wed 16 Dec",
      "Tue 15 Dec",
      "Mon 14 Dec",
      "Sun 13 Dec",
      "Sat 12 Dec",
    ]);
    expect(options.map((o) => o.value)).toEqual([
      "2026-12-18",
      "2026-12-17",
      "2026-12-16",
      "2026-12-15",
      "2026-12-14",
      "2026-12-13",
      "2026-12-12",
    ]);
  });
});

describe("start time helpers", () => {
  it("rounds now minus the duration down to five minutes and clamps at midnight", () => {
    const now = new Date(2026, 11, 18, 16, 10);
    expect(defaultStartMinutes(now, 3600)).toBe(15 * 60 + 10);
    expect(defaultStartMinutes(now, 3900)).toBe(15 * 60 + 5);
    expect(defaultStartMinutes(new Date(2026, 11, 18, 0, 20), 3600)).toBe(0);
    expect(formatClock(0)).toBe("00:00");
    expect(formatClock(15 * 60 + 5)).toBe("15:05");
  });

  it("parses HH:MM only", () => {
    expect(parseClock("14:20")).toBe(14 * 60 + 20);
    expect(parseClock("00:00")).toBe(0);
    expect(parseClock("23:59")).toBe(23 * 60 + 59);
    expect(parseClock("24:00")).toBeNull();
    expect(parseClock("9:05")).toBeNull();
    expect(parseClock("12:60")).toBeNull();
    expect(parseClock("")).toBeNull();
  });
});

describe("formatEntryWhen", () => {
  const now = new Date(2026, 11, 18, 16, 10);

  it("labels today, yesterday, this week and older days in wall clock time", () => {
    expect(formatEntryWhen(Date.UTC(2026, 11, 18, 13, 15), now)).toBe("Today 13:15");
    expect(formatEntryWhen(Date.UTC(2026, 11, 17, 9, 40), now)).toBe("Yesterday 09:40");
    expect(formatEntryWhen(Date.UTC(2026, 11, 16, 9, 40), now)).toBe("Wed 09:40");
    expect(formatEntryWhen(Date.UTC(2026, 11, 12, 9, 40), now)).toBe("Sat 09:40");
    expect(formatEntryWhen(Date.UTC(2026, 11, 10, 9, 40), now)).toBe("10 Dec");
    expect(formatEntryWhen(Date.UTC(2025, 10, 12, 9, 40), now)).toBe("12 Nov 2025");
  });
});
