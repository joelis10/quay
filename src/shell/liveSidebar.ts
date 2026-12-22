import type { Dashboard, SpaceSummary } from "../bindings";
import { dashboardIconName, normaliseDashboardIcon } from "../dashboard/icons";
import type { SidebarAction, SidebarItem, SidebarSection } from "./sidebarModel";

export type SidebarOverlay = {
  order: Record<string, string[]>;
  hidden: string[];
  labels: Record<string, string>;
};

export const emptyOverlay: SidebarOverlay = { order: {}, hidden: [], labels: {} };

function applyOverlay(sectionId: string, items: SidebarItem[], overlay: SidebarOverlay): SidebarItem[] {
  const order = overlay.order?.[sectionId] ?? [];
  const hidden = overlay.hidden ?? [];
  const labels = overlay.labels ?? {};
  const byId = new Map(items.map((item) => [item.id, item]));
  const ordered: SidebarItem[] = [];
  for (const id of order) {
    const item = byId.get(id);
    if (item) {
      ordered.push(item);
      byId.delete(id);
    }
  }
  for (const item of items) {
    if (byId.has(item.id)) ordered.push(item);
  }
  return ordered.map((item) => {
    let next = item;
    const label = labels[item.id];
    if (label && label !== next.label) next = { ...next, label };
    if (hidden.includes(item.id) && !next.hidden) next = { ...next, hidden: true };
    return next;
  });
}

export function buildSections(
  dashboards: Dashboard[],
  spaces: SpaceSummary[],
  overlay: SidebarOverlay,
  todayTotal?: string | null,
): SidebarSection[] {
  const hidden = overlay.hidden ?? [];
  // Dashboard names and order live in the saved dashboards, not the sidebar overlay.
  const dashItems: SidebarItem[] = dashboards.map((dashboard) => {
    const icon = normaliseDashboardIcon(dashboard.icon);
    return {
      id: `dash:${dashboard.id}`,
      label: dashboard.name,
      icon: dashboardIconName(icon),
      dashboardIcon: icon,
      ...(hidden.includes(`dash:${dashboard.id}`) ? { hidden: true } : {}),
    };
  });

  const spaceItems: SidebarItem[] = [...spaces]
    .sort((a, b) => a.space.name.localeCompare(b.space.name))
    .map((summary) => ({
      id: `space:${summary.space.key}`,
      label: summary.space.name,
      spaceKey: summary.space.key,
      colour: summary.colour,
      meta: summary.count == null ? "loading" : summary.count === 0 ? undefined : summary.count,
    }));

  const timeItems: SidebarItem[] = [
    {
      id: "timesheet",
      label: "Timesheet",
      icon: "clock",
      ...(todayTotal ? { meta: todayTotal } : {}),
    },
  ];

  return [
    {
      id: "dashboards",
      title: "Dashboards",
      items: dashItems,
    },
    {
      id: "spaces",
      title: "Spaces",
      items: applyOverlay("spaces", spaceItems, overlay),
    },
    {
      id: "time",
      title: "Time",
      items: applyOverlay("time", timeItems, overlay),
    },
  ];
}

export function setHidden(
  overlay: SidebarOverlay,
  ids: string[],
  hidden: boolean,
): SidebarOverlay {
  const current = overlay.hidden ?? [];
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const id of current) {
    if (!seen.has(id)) {
      seen.add(id);
      unique.push(id);
    }
  }
  const remove = new Set(ids);
  let next: string[];
  if (hidden) {
    next = [...unique];
    for (const id of ids) {
      if (!seen.has(id)) {
        seen.add(id);
        next.push(id);
      }
    }
  } else {
    next = unique.filter((id) => !remove.has(id));
  }
  const unchanged = next.length === current.length && next.every((id, index) => id === current[index]);
  if (unchanged) return overlay;
  return {
    ...overlay,
    order: overlay.order ?? {},
    hidden: next,
    labels: overlay.labels ?? {},
  };
}

export function reorderSection(
  overlay: SidebarOverlay,
  sectionId: string,
  orderedIds: string[],
): SidebarOverlay {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const id of orderedIds) {
    if (!seen.has(id)) {
      seen.add(id);
      unique.push(id);
    }
  }
  const current = overlay.order?.[sectionId] ?? [];
  if (current.length === unique.length && current.every((id, index) => id === unique[index])) {
    return overlay;
  }
  return {
    ...overlay,
    order: { ...(overlay.order ?? {}), [sectionId]: unique },
    hidden: overlay.hidden ?? [],
    labels: overlay.labels ?? {},
  };
}

export function applySidebarAction(
  overlay: SidebarOverlay,
  action: SidebarAction,
  sections: SidebarSection[],
): SidebarOverlay {
  switch (action.type) {
    case "rename": {
      const label = action.label.trim();
      if (!label) return overlay;
      return { ...overlay, labels: { ...overlay.labels, [action.id]: label } };
    }
    case "hide": {
      if (overlay.hidden.includes(action.id)) return overlay;
      return { ...overlay, hidden: [...overlay.hidden, action.id] };
    }
    case "show": {
      if (!overlay.hidden.includes(action.id)) return overlay;
      return { ...overlay, hidden: overlay.hidden.filter((id) => id !== action.id) };
    }
    case "move": {
      const section = sections.find((s) => s.items.some((item) => item.id === action.id));
      if (!section) return overlay;
      const ids = section.items.map((item) => item.id);
      if (action.beforeId !== null && (action.beforeId === action.id || !ids.includes(action.beforeId))) {
        return overlay;
      }
      const from = ids.indexOf(action.id);
      const rest = ids.filter((id) => id !== action.id);
      const to = action.beforeId === null ? rest.length : rest.indexOf(action.beforeId);
      if (to < 0 || to === from) return overlay;
      const next = [...rest.slice(0, to), action.id, ...rest.slice(to)];
      return { ...overlay, order: { ...overlay.order, [section.id]: next } };
    }
  }
}
