import { describe, expect, it } from "vitest";
import {
  SETTINGS_DEFAULT_SECTION,
  SETTINGS_NAV,
  isSettingsLocation,
  isSettingsSection,
  settingsDestinationLabel,
  settingsId,
  settingsSection,
  settingsSectionLabel,
} from "./sections";

describe("settings locations", () => {
  it("formats section ids as settings:{section}", () => {
    expect(settingsId("accounts")).toBe("settings:accounts");
    expect(settingsId("sidebar")).toBe("settings:sidebar");
    expect(settingsId("tickets")).toBe("settings:tickets");
  });

  it("parses plain settings as the default Accounts section", () => {
    expect(SETTINGS_DEFAULT_SECTION).toBe("accounts");
    expect(settingsSection("settings")).toBe("accounts");
  });

  it("parses enabled section ids and round-trips formatting", () => {
    const enabled = SETTINGS_NAV.filter((item) => item.enabled).map((item) => item.id);
    expect(enabled).toEqual([
      "accounts",
      "sidebar",
      "notifications",
      "appearance",
      "tickets",
      "actions",
      "tracking",
      "pots",
      "ai",
    ]);
    for (const section of enabled) {
      const id = settingsId(section as "accounts" | "sidebar" | "tickets" | "tracking");
      expect(settingsSection(id)).toBe(section);
    }
    expect(settingsSection("settings:accounts")).toBe("accounts");
    expect(settingsSection("settings:sidebar")).toBe("sidebar");
    expect(settingsSection("settings:tickets")).toBe("tickets");
    expect(settingsSection("settings:tracking")).toBe("tracking");
  });

  it("maps the old settings:spaces location to Sidebar", () => {
    expect(settingsSection("settings:spaces")).toBe("sidebar");
    expect(settingsDestinationLabel("settings:spaces")).toBe("Sidebar settings");
    expect(isSettingsLocation("settings:spaces")).toBe(true);
    expect(isSettingsSection("spaces")).toBe(false);
    expect(isSettingsSection("sidebar")).toBe(true);
  });

  it("rejects non-settings, unknown and disabled sections", () => {
    expect(settingsSection("dash:support")).toBeNull();
    expect(settingsSection("ticket:HAL-482")).toBeNull();
    expect(settingsSection("settings")).not.toBeNull();
    expect(settingsSection("settings:")).toBeNull();
    expect(settingsSection("settings:mystery")).toBeNull();
    expect(settingsSection("settings:notifications")).toBe("notifications");
    expect(settingsSection("settings:appearance")).toBe("appearance");
    expect(settingsSection("settings:actions")).toBe("actions");
    expect(settingsSection("settings:pots")).toBe("pots");
    expect(settingsSection("settings:ai")).toBe("ai");
    expect(isSettingsSection("notifications")).toBe(true);
    expect(isSettingsSection("mystery")).toBe(false);
    expect(isSettingsSection("tracking")).toBe(true);
  });

  it("recognises settings and settings:* locations for highlighting and titles", () => {
    expect(isSettingsLocation("settings")).toBe(true);
    expect(isSettingsLocation("settings:spaces")).toBe(true);
    expect(isSettingsLocation("settings:sidebar")).toBe(true);
    expect(isSettingsLocation("settings:notifications")).toBe(true);
    expect(isSettingsLocation("settings:mystery")).toBe(true);
    expect(isSettingsLocation("settings2")).toBe(false);
    expect(isSettingsLocation("dash:support")).toBe(false);
    expect(isSettingsLocation("ticket:HAL-482")).toBe(false);
  });

  it("names settings destinations with their section for tooltips", () => {
    expect(settingsSectionLabel("accounts")).toBe("Accounts");
    expect(settingsSectionLabel("sidebar")).toBe("Sidebar");
    expect(settingsSectionLabel("tickets")).toBe("Tickets");
    expect(settingsSectionLabel("tracking")).toBe("Timesheet");
    expect(settingsDestinationLabel("settings")).toBe("Accounts settings");
    expect(settingsDestinationLabel("settings:tracking")).toBe("Timesheet settings");
    expect(settingsDestinationLabel("settings:accounts")).toBe("Accounts settings");
    expect(settingsDestinationLabel("settings:sidebar")).toBe("Sidebar settings");
    expect(settingsDestinationLabel("settings:spaces")).toBe("Sidebar settings");
    expect(settingsDestinationLabel("settings:tickets")).toBe("Tickets settings");
    expect(settingsDestinationLabel("settings:notifications")).toBe("Notifications settings");
    expect(settingsDestinationLabel("dash:support")).toBeNull();
  });
});
