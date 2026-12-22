import { describe, expect, it } from "vitest";
import type { Dashboard } from "../bindings";
import {
  adoptImportedDashboard,
  createEmptyDashboard,
  duplicateDashboard,
  importedDashboardName,
  reorderDashboards,
  uniqueDashboardName,
} from "./dashboardList";

function dashboard(id: string, name: string): Dashboard {
  return {
    id,
    name,
    panels: [
      {
        id: `${id}-panel`,
        title: "Notes",
        accent: "#c48a1c",
        width: "third",
        tall: false,
        kind: { type: "notes", text: "" },
      },
    ],
  };
}

describe("dashboard list helpers", () => {
  it("makes unique names for new and duplicated dashboards", () => {
    const list = [dashboard("a", "New dashboard"), dashboard("b", "New dashboard 2")];
    expect(uniqueDashboardName("New dashboard", list)).toBe("New dashboard 3");
    expect(createEmptyDashboard(list).name).toBe("New dashboard 3");
    expect(duplicateDashboard(list[0] as Dashboard, list).name).toBe("New dashboard copy");
  });

  it("adds (imported) only when the name clashes", () => {
    const list = [dashboard("a", "Support desk")];
    expect(importedDashboardName("Support desk", list)).toBe("Support desk (imported)");
    expect(importedDashboardName("Other", list)).toBe("Other");
  });

  it("regenerates clashing ids when adopting an imported dashboard", () => {
    const existing = [dashboard("same", "Support desk")];
    const panel = dashboard("same", "").panels[0];
    if (!panel) throw new Error("missing panel fixture");
    const adopted = adoptImportedDashboard(
      { ...dashboard("same", "Support desk"), panels: [{ ...panel, id: "same-panel" }] },
      existing,
    );
    expect(adopted.id).not.toBe("same");
    expect(adopted.name).toBe("Support desk (imported)");
    expect(adopted.panels[0]?.id).not.toBe("same-panel");
  });

  it("reorders before a target or to the end and ignores no-ops", () => {
    const list = [dashboard("a", "A"), dashboard("b", "B"), dashboard("c", "C")];
    expect(reorderDashboards(list, "a", "c")?.map((item) => item.id)).toEqual(["b", "a", "c"]);
    expect(reorderDashboards(list, "c", null)).toBeNull();
    expect(reorderDashboards(list, "a", null)?.map((item) => item.id)).toEqual(["b", "c", "a"]);
    expect(reorderDashboards(list, "a", "a")).toBeNull();
    expect(reorderDashboards(list, "a", "missing")).toBeNull();
    expect(reorderDashboards(list, "b", "c")).toBeNull();
  });
});
