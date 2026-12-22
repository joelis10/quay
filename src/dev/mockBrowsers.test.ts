import { describe, expect, it } from "vitest";
import { mockBrowserDelay, mockInstalledBrowsers } from "./mockBrowsers";

describe("mock browsers", () => {
  it("serves a realistic installed list with icons and a fallback", () => {
    const browsers = mockInstalledBrowsers(new URLSearchParams());
    expect(browsers.map((browser) => browser.name)).toEqual([
      "Arc",
      "Firefox",
      "Google Chrome",
      "Helium",
      "Ladybird",
      "Safari",
    ]);
    const ladybird = browsers.find((browser) => browser.name === "Ladybird");
    expect(ladybird?.icon).toBeNull();
    expect(ladybird?.capability).toBe("titlesOnly");
    expect(browsers.filter((browser) => browser.icon?.startsWith("data:image/png;base64,")).length).toBe(
      5,
    );
  });

  it("supports browsers=none and browsers=slow", () => {
    expect(mockInstalledBrowsers(new URLSearchParams("browsers=none"))).toEqual([]);
    expect(mockBrowserDelay(new URLSearchParams("browsers=slow"))).toBe(1200);
    expect(mockBrowserDelay(new URLSearchParams())).toBe(0);
    expect(
      mockInstalledBrowsers(new URLSearchParams("browsers=discover")).some(
        (browser) => browser.name === "Brave",
      ),
    ).toBe(false);
    expect(
      mockInstalledBrowsers(new URLSearchParams("browsers=discover"), true).some(
        (browser) => browser.name === "Brave",
      ),
    ).toBe(true);
  });
});
