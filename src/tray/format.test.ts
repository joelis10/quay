import { describe, expect, it } from "vitest";
import { formatElapsed, keepRunningLabel } from "./format";

describe("formatElapsed", () => {
  it("formats seconds, minutes and hours with a fixed width", () => {
    expect(formatElapsed(0)).toBe("0:00");
    expect(formatElapsed(7)).toBe("0:07");
    expect(formatElapsed(754)).toBe("12:34");
    expect(formatElapsed(3723)).toBe("1:02:03");
    expect(formatElapsed(-5)).toBe("0:00");
  });
});

describe("keepRunningLabel", () => {
  it("uses the platform's name for the tray and a neutral label before it is known", () => {
    expect(keepRunningLabel("macos")).toBe("Keep running in the menu bar");
    expect(keepRunningLabel("linux")).toBe("Keep running in the system tray");
    expect(keepRunningLabel("other")).toBe("Keep running in the tray");
    expect(keepRunningLabel(null)).toBe("Keep running in the tray");
  });
});
