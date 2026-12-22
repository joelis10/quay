export const SETTINGS_NAV = [
  { id: "accounts", label: "Accounts", enabled: true },
  { id: "sidebar", label: "Sidebar", enabled: true },
  { id: "notifications", label: "Notifications", enabled: true },
  { id: "appearance", label: "Appearance", enabled: true },
  { id: "tickets", label: "Tickets", enabled: true },
  { id: "actions", label: "Quick actions", enabled: true },
  { id: "tracking", label: "Timesheet", enabled: true },
  { id: "pots", label: "Pots", enabled: true },
  { id: "ai", label: "AI", enabled: true },
] as const;

type SettingsNavEntry = (typeof SETTINGS_NAV)[number];

export type SettingsSection = Extract<SettingsNavEntry, { enabled: true }>["id"];

export const SETTINGS_DEFAULT_SECTION: SettingsSection = "accounts";

const SETTINGS_PREFIX = "settings";
const SECTION_PREFIX = `${SETTINGS_PREFIX}:`;

/** Older saved locations still open their current section. */
const LEGACY_SECTIONS: Record<string, SettingsSection> = {
  spaces: "sidebar",
};

export function isSettingsSection(value: string): value is SettingsSection {
  return SETTINGS_NAV.some((item) => item.enabled && item.id === value);
}

export function isSettingsLocation(id: string): boolean {
  return id === SETTINGS_PREFIX || id.startsWith(SECTION_PREFIX);
}

export function settingsId(section: SettingsSection): string {
  return `${SECTION_PREFIX}${section}`;
}

export function settingsSection(id: string): SettingsSection | null {
  if (id === SETTINGS_PREFIX) return SETTINGS_DEFAULT_SECTION;
  if (!id.startsWith(SECTION_PREFIX)) return null;
  const raw = id.slice(SECTION_PREFIX.length);
  const candidate = LEGACY_SECTIONS[raw] ?? raw;
  return isSettingsSection(candidate) ? candidate : null;
}

export function settingsSectionLabel(section: SettingsSection): string {
  return SETTINGS_NAV.find((item) => item.id === section)?.label ?? "Settings";
}

export function settingsDestinationLabel(id: string): string | null {
  const section = settingsSection(id);
  return section ? `${settingsSectionLabel(section)} settings` : null;
}
