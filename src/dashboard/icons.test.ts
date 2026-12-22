import { describe, expect, it } from "vitest";
import { DASHBOARD_ICONS, dashboardIconLabel, dashboardIconName, normaliseDashboardIcon } from "./icons";

describe("dashboard icons", () => {
  it("offers 24 outlined choices with unique ids and labels", () => {
    expect(DASHBOARD_ICONS).toHaveLength(24);
    expect(new Set(DASHBOARD_ICONS.map((icon) => icon.id)).size).toBe(24);
    expect(new Set(DASHBOARD_ICONS.map((icon) => icon.label)).size).toBe(24);
    expect(DASHBOARD_ICONS.map((icon) => icon.id)).toEqual([
      "grid",
      "inbox",
      "flag",
      "star",
      "bolt",
      "chart",
      "list",
      "users",
      "briefcase",
      "wrench",
      "bug",
      "rocket",
      "calendar",
      "clock",
      "folder",
      "tag",
      "heart",
      "shield",
      "globe",
      "code",
      "headset",
      "home",
      "layers",
      "target",
    ]);
  });

  it("falls back to grid for missing or unknown icons", () => {
    expect(normaliseDashboardIcon(undefined)).toBe("grid");
    expect(normaliseDashboardIcon("")).toBe("grid");
    expect(normaliseDashboardIcon("gantt")).toBe("grid");
    expect(normaliseDashboardIcon("rocket")).toBe("rocket");
    expect(dashboardIconName("calendar")).toBe("cal");
    expect(dashboardIconName("rocket")).toBe("rocket");
    expect(dashboardIconName("nope")).toBe("grid");
    expect(dashboardIconLabel("rocket")).toBe("Rocket");
    expect(dashboardIconLabel("nope")).toBe("Grid");
  });
});
