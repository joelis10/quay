import type { IconName } from "../ui/Icon";
import type { DashboardIconId } from "../dashboard/icons";

export type SidebarItem = {
  id: string;
  label: string;
  icon?: IconName;
  /** Stored dashboard icon id, so the icon modal can mark the current choice. */
  dashboardIcon?: DashboardIconId;
  /** Space key for rendering the Space logo tile. */
  spaceKey?: string;
  colour?: string;
  meta?: string | number | "loading";
  hidden?: boolean;
};

export type SidebarSection = {
  id: "dashboards" | "spaces" | "filters" | "time";
  title: string;
  items: SidebarItem[];
};

export type SidebarAction =
  | { type: "rename"; id: string; label: string }
  | { type: "hide"; id: string }
  | { type: "show"; id: string }
  | { type: "move"; id: string; beforeId: string | null };

/** Dashboard-specific actions that save through `saveDashboards`. */
export type DashboardSidebarAction =
  | { type: "new" }
  | { type: "import" }
  | { type: "rename"; dashboardId: string; name: string }
  | { type: "icon"; dashboardId: string; icon: DashboardIconId }
  | { type: "duplicate"; dashboardId: string }
  | { type: "export"; dashboardId: string }
  | { type: "delete"; dashboardId: string }
  | { type: "move"; dashboardId: string; beforeId: string | null };

function mapItem(
  sections: SidebarSection[],
  id: string,
  fn: (item: SidebarItem) => SidebarItem,
): SidebarSection[] {
  let changed = false;
  const next = sections.map((section) => {
    if (!section.items.some((item) => item.id === id)) return section;
    let sectionChanged = false;
    const items = section.items.map((item) => {
      if (item.id !== id) return item;
      const updated = fn(item);
      if (updated !== item) {
        changed = true;
        sectionChanged = true;
      }
      return updated;
    });
    return sectionChanged ? { ...section, items } : section;
  });
  return changed ? next : sections;
}

function move(sections: SidebarSection[], id: string, beforeId: string | null): SidebarSection[] {
  const sectionIndex = sections.findIndex((s) => s.items.some((item) => item.id === id));
  if (sectionIndex < 0 || beforeId === id) return sections;
  const section = sections[sectionIndex];
  if (!section) return sections;
  const from = section.items.findIndex((item) => item.id === id);
  const item = section.items[from];
  if (!item) return sections;
  if (beforeId !== null && !section.items.some((i) => i.id === beforeId)) return sections;
  const rest = section.items.filter((i) => i.id !== id);
  const to = beforeId === null ? rest.length : rest.findIndex((i) => i.id === beforeId);
  if (to === from) return sections;
  const items = [...rest.slice(0, to), item, ...rest.slice(to)];
  return sections.map((s, i) => (i === sectionIndex ? { ...s, items } : s));
}

export function sidebarReducer(sections: SidebarSection[], action: SidebarAction): SidebarSection[] {
  switch (action.type) {
    case "rename": {
      const label = action.label.trim();
      if (!label) return sections;
      return mapItem(sections, action.id, (item) => (item.label === label ? item : { ...item, label }));
    }
    case "hide":
      return mapItem(sections, action.id, (item) => (item.hidden ? item : { ...item, hidden: true }));
    case "show":
      return mapItem(sections, action.id, (item) => (item.hidden ? { ...item, hidden: false } : item));
    case "move":
      return move(sections, action.id, action.beforeId);
  }
}
