import { describe, expect, it } from "vitest";
import type { TempoEntry } from "../bindings";
import {
  computeHourRange,
  defaultStartMinutes,
  HOUR_PX,
  layoutDayEntries,
  MIN_CARD_PX,
  roundToQuarter,
  startMinutesOfDay,
} from "./layout";

function entry(
  id: string,
  started: number,
  durationSeconds: number,
  overrides: Partial<TempoEntry> = {},
): TempoEntry {
  return {
    tempoId: id,
    issueId: "issue-1",
    issueKey: "HAL-1",
    issueSummary: "Summary",
    started,
    durationSeconds,
    description: "Work",
    ...overrides,
  };
}

const at = (hour: number, minute = 0) => Date.UTC(2026, 11, 17, hour, minute);

describe("day layout", () => {
  it("reads wall-clock start times with UTC getters, never shifted by a local zone", () => {
    expect(startMinutesOfDay(at(13, 0))).toBe(13 * 60);
    expect(startMinutesOfDay(at(0, 5))).toBe(5);
  });

  it("grows the hour range to fit entries and defaults to 08:00 to 18:00", () => {
    expect(computeHourRange([])).toEqual({ startHour: 8, endHour: 18 });
    expect(
      computeHourRange([entry("a", at(7, 2), 38 * 60), entry("b", at(17, 0), 90 * 60)]),
    ).toEqual({ startHour: 7, endHour: 19 });
    expect(computeHourRange([entry("c", at(21, 0), 31 * 60)])).toEqual({
      startHour: 8,
      endHour: 22,
    });
    expect(computeHourRange([], { nowMinutes: 21 * 60 + 30 })).toEqual({
      startHour: 8,
      endHour: 22,
    });
    expect(computeHourRange([], { nowMinutes: 6 * 60 })).toEqual({
      startHour: 6,
      endHour: 18,
    });
  });

  it("places overlapping entries side by side and short ones readable", () => {
    const entries = [
      entry("b", at(10, 45), 45 * 60),
      entry("a", at(10, 30), 30 * 60),
      entry("tiny", at(14, 10), 5 * 60),
      entry("after", at(14, 20), 60 * 60),
    ];
    const laid = layoutDayEntries(entries, 8);
    const a = laid.find((item) => item.entry.tempoId === "a");
    const b = laid.find((item) => item.entry.tempoId === "b");
    expect(a?.columns).toBe(2);
    expect(b?.columns).toBe(2);
    expect(new Set([a?.column, b?.column])).toEqual(new Set([0, 1]));
    expect(a?.top).toBe((2.5 + 0) * HOUR_PX);

    const tiny = laid.find((item) => item.entry.tempoId === "tiny");
    expect(tiny?.tiny).toBe(true);
    expect(tiny?.height).toBe(MIN_CARD_PX);
    expect(tiny?.height).toBeGreaterThanOrEqual(22);

    // 10 minutes is still a short, readable single-line card.
    const ten = layoutDayEntries([entry("ten", at(9, 0), 10 * 60)], 8)[0];
    expect(ten?.tiny).toBe(true);
    expect(ten?.height).toBe(MIN_CARD_PX);
  });

  it("starts from the end of the last entry or 09:00 and snaps slots to 15 minutes", () => {
    expect(defaultStartMinutes([])).toBe(9 * 60);
    expect(
      defaultStartMinutes([entry("a", at(9, 0), 60 * 60), entry("b", at(13, 15), 55 * 60)]),
    ).toBe(14 * 60 + 10);
    expect(roundToQuarter(8 * 60 + 23)).toBe(8 * 60 + 30);
    expect(roundToQuarter(8 * 60 + 7)).toBe(8 * 60);
    expect(roundToQuarter(25 * 60)).toBe(23 * 60 + 45);
  });
});
