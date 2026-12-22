import { describe, expect, it } from "vitest";
import { capBadge, capCount, shortcutLabel, sortByName } from "./format";

describe("capCount", () => {
  it("formats counts below the cap with British grouping", () => {
    expect(capCount(0)).toBe("0");
    expect(capCount(8)).toBe("8");
    expect(capCount(999)).toBe("999");
    expect(capCount(1234, 5000)).toBe("1,234");
  });

  it("caps counts above 999 by default", () => {
    expect(capCount(1000)).toBe("999+");
    expect(capCount(1284)).toBe("999+");
  });

  it("accepts a custom cap", () => {
    expect(capCount(1284, 99)).toBe("99+");
    expect(capCount(99, 99)).toBe("99");
  });
});

describe("capBadge", () => {
  it("caps notification badges at 99+", () => {
    expect(capBadge(1)).toBe("1");
    expect(capBadge(99)).toBe("99");
    expect(capBadge(100)).toBe("99+");
    expect(capBadge(150)).toBe("99+");
  });
});

describe("shortcutLabel", () => {
  it("uses Command on macOS", () => {
    expect(shortcutLabel("macos", "K")).toBe("\u2318K");
  });

  it("uses Ctrl on Linux and other platforms", () => {
    expect(shortcutLabel("linux", "K")).toBe("Ctrl+K");
    expect(shortcutLabel("other", "K")).toBe("Ctrl+K");
  });

  it("splits multi-key shortcuts on Linux", () => {
    expect(shortcutLabel("linux", "N")).toBe("Ctrl+N");
  });

  it("keeps a named key like Enter readable", () => {
    expect(shortcutLabel("macos", "Enter")).toBe("⌘Enter");
    expect(shortcutLabel("linux", "Enter")).toBe("Ctrl+Enter");
    expect(shortcutLabel("other", "Enter")).toBe("Ctrl+Enter");
  });
});

describe("sortByName", () => {
  it("sorts case-insensitively with numbers in order, without changing the input", () => {
    const input = [{ n: "waiting" }, { n: "Done" }, { n: "Step 10" }, { n: "Step 2" }, { n: "awaiting detail" }];
    const sorted = sortByName(input, (item) => item.n).map((item) => item.n);
    expect(sorted).toEqual(["awaiting detail", "Done", "Step 2", "Step 10", "waiting"]);
    expect(input[0]?.n).toBe("waiting");
  });
});
