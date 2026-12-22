import { describe, expect, it } from "vitest";
import { formatDuration, parseDuration } from "./duration";

describe("parseDuration", () => {
  it("parses hours, minutes and bare minutes", () => {
    expect(parseDuration("1h 05m")).toBe(3900);
    expect(parseDuration("1h5m")).toBe(3900);
    expect(parseDuration("1h")).toBe(3600);
    expect(parseDuration("90m")).toBe(5400);
    expect(parseDuration("90")).toBe(5400);
  });

  it("parses decimal hours with a dot or comma", () => {
    expect(parseDuration("1.5h")).toBe(5400);
    expect(parseDuration("1,5h")).toBe(5400);
    expect(parseDuration("0.5h")).toBe(1800);
  });

  it("parses clock-style hours and minutes", () => {
    expect(parseDuration("1:30")).toBe(5400);
    expect(parseDuration("0:15")).toBe(900);
    expect(parseDuration("24:00")).toBe(86400);
  });

  it("ignores spaces and case", () => {
    expect(parseDuration("  1H   05M ")).toBe(3900);
    expect(parseDuration("2 H")).toBe(7200);
    expect(parseDuration("\t45 M\n")).toBe(2700);
  });

  it("accepts one minute up to 24 hours", () => {
    expect(parseDuration("1m")).toBe(60);
    expect(parseDuration("24h")).toBe(86400);
  });

  it("rejects invalid, zero, under a minute and over 24 hours", () => {
    for (const bad of [
      "",
      "   ",
      "abc",
      "h",
      "1x",
      "1h 2x",
      "-1h",
      "0",
      "0h",
      "0m",
      "0:00",
      "0.5m",
      "1:60",
      "25h",
      "24h 1m",
      "1441m",
      "90 30",
      "1h 30",
      "1.2.3h",
    ]) {
      expect(parseDuration(bad), bad).toBeNull();
    }
  });
});

describe("formatDuration", () => {
  it("formats hours and minutes with a two-digit minute", () => {
    expect(formatDuration(3900)).toBe("1h 05m");
    expect(formatDuration(2700)).toBe("45m");
    expect(formatDuration(7200)).toBe("2h");
    expect(formatDuration(8100)).toBe("2h 15m");
    expect(formatDuration(0)).toBe("0m");
    expect(formatDuration(Number.NaN)).toBe("0m");
  });
});
