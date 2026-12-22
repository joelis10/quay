import type { IconName } from "../ui/Icon";

/** Dashboard icon choices. Keep the ids in sync with `DASHBOARD_ICONS` in
 * `crates/quay-core/src/dashboard.rs`. */
export const DASHBOARD_ICONS = [
  { id: "grid", label: "Grid", icon: "grid" },
  { id: "inbox", label: "Inbox", icon: "inbox" },
  { id: "flag", label: "Flag", icon: "flag" },
  { id: "star", label: "Star", icon: "star" },
  { id: "bolt", label: "Bolt", icon: "bolt" },
  { id: "chart", label: "Chart", icon: "chart" },
  { id: "list", label: "List", icon: "bulletList" },
  { id: "users", label: "Users", icon: "users" },
  { id: "briefcase", label: "Briefcase", icon: "briefcase" },
  { id: "wrench", label: "Wrench", icon: "wrench" },
  { id: "bug", label: "Bug", icon: "bug" },
  { id: "rocket", label: "Rocket", icon: "rocket" },
  { id: "calendar", label: "Calendar", icon: "cal" },
  { id: "clock", label: "Clock", icon: "clock" },
  { id: "folder", label: "Folder", icon: "folder" },
  { id: "tag", label: "Tag", icon: "tag" },
  { id: "heart", label: "Heart", icon: "heart" },
  { id: "shield", label: "Shield", icon: "shield" },
  { id: "globe", label: "Globe", icon: "globe" },
  { id: "code", label: "Code", icon: "code" },
  { id: "headset", label: "Headset", icon: "headset" },
  { id: "home", label: "Home", icon: "home" },
  { id: "layers", label: "Layers", icon: "layers" },
  { id: "target", label: "Target", icon: "target" },
] as const satisfies readonly { id: string; label: string; icon: IconName }[];

export type DashboardIconId = (typeof DASHBOARD_ICONS)[number]["id"];

export const DEFAULT_DASHBOARD_ICON: DashboardIconId = "grid";

const BY_ID = new Map<string, (typeof DASHBOARD_ICONS)[number]>(
  DASHBOARD_ICONS.map((choice) => [choice.id, choice]),
);

/** A known icon id, or `grid` for a missing or unknown one. */
export function normaliseDashboardIcon(value: unknown): DashboardIconId {
  return typeof value === "string" && BY_ID.has(value)
    ? (value as DashboardIconId)
    : DEFAULT_DASHBOARD_ICON;
}

export function dashboardIconName(value: unknown): IconName {
  return BY_ID.get(normaliseDashboardIcon(value))?.icon ?? "grid";
}

export function dashboardIconLabel(value: unknown): string {
  return BY_ID.get(normaliseDashboardIcon(value))?.label ?? "Grid";
}
