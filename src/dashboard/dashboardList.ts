import type { Dashboard, Panel } from "../bindings";
import { normaliseDashboardIcon } from "./icons";

let idSeq = 0;

function freshId(prefix: string, taken: Set<string>): string {
  let id: string;
  do {
    idSeq += 1;
    id = `${prefix}-${Date.now().toString(36)}-${idSeq}`;
  } while (taken.has(id));
  return id;
}

function takenDashboardIds(list: Dashboard[]): Set<string> {
  return new Set(list.map((dashboard) => dashboard.id));
}

/** A name not already in the list: the base, then " 2", " 3" and so on. */
export function uniqueDashboardName(base: string, existing: Dashboard[]): string {
  const clean = base.trim() || "Dashboard";
  const names = new Set(existing.map((dashboard) => dashboard.name));
  if (!names.has(clean)) return clean;
  let n = 2;
  while (names.has(`${clean} ${n}`)) n += 1;
  return `${clean} ${n}`;
}

/** Only a clashing import gets the "(imported)" suffix. */
export function importedDashboardName(name: string, existing: Dashboard[]): string {
  const base = name.trim() || "Imported dashboard";
  if (!existing.some((dashboard) => dashboard.name === base)) return base;
  return uniqueDashboardName(`${base} (imported)`, existing);
}

function freshPanels(panels: Panel[], prefix: string): Panel[] {
  const taken = new Set(panels.map((panel) => panel.id));
  return panels.map((panel) => ({ ...panel, id: freshId(prefix, taken) }));
}

export function createEmptyDashboard(existing: Dashboard[]): Dashboard {
  const id = freshId("dash", takenDashboardIds(existing));
  return {
    id,
    name: uniqueDashboardName("New dashboard", existing),
    icon: "grid",
    panels: [],
  };
}

export function duplicateDashboard(source: Dashboard, existing: Dashboard[]): Dashboard {
  const copy = JSON.parse(JSON.stringify(source)) as Dashboard;
  copy.id = freshId("dash", takenDashboardIds(existing));
  copy.name = uniqueDashboardName(`${source.name} copy`, existing);
  copy.icon = normaliseDashboardIcon(copy.icon);
  copy.panels = freshPanels(copy.panels, "panel");
  return copy;
}

/** Gives an imported dashboard fresh ids if any clash with the local list. */
export function adoptImportedDashboard(imported: Dashboard, existing: Dashboard[]): Dashboard {
  const copy = JSON.parse(JSON.stringify(imported)) as Dashboard;
  copy.name = importedDashboardName(copy.name, existing);
  copy.icon = normaliseDashboardIcon(copy.icon);
  if (takenDashboardIds(existing).has(copy.id)) {
    copy.id = freshId("dash", takenDashboardIds(existing));
  }
  const panelIds = new Set<string>();
  for (const dashboard of existing) for (const panel of dashboard.panels) panelIds.add(panel.id);
  copy.panels = copy.panels.map((panel) => {
    if (!panelIds.has(panel.id)) return panel;
    return { ...panel, id: freshId("panel", panelIds) };
  });
  return copy;
}

export function reorderDashboards(
  list: Dashboard[],
  id: string,
  beforeId: string | null,
): Dashboard[] | null {
  if (id === beforeId) return null;
  const from = list.findIndex((dashboard) => dashboard.id === id);
  if (from < 0) return null;
  if (beforeId !== null && !list.some((dashboard) => dashboard.id === beforeId)) return null;
  const rest = list.filter((dashboard) => dashboard.id !== id);
  const to = beforeId === null ? rest.length : rest.findIndex((dashboard) => dashboard.id === beforeId);
  if (to < 0 || to === from) return null;
  const moved = list[from];
  if (!moved) return null;
  return [...rest.slice(0, to), moved, ...rest.slice(to)];
}
