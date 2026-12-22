import { describe, expect, it } from "vitest";
import { sidebarReducer, type SidebarSection } from "./sidebarModel";

function base(): SidebarSection[] {
  return [
    {
      id: "dashboards",
      title: "Dashboards",
      items: [
        { id: "a", label: "Alpha", icon: "grid" },
        { id: "b", label: "Beta", icon: "grid" },
        { id: "c", label: "Gamma", icon: "grid" },
      ],
    },
    {
      id: "spaces",
      title: "Spaces",
      items: [
        { id: "s1", label: "One", colour: "#e4572e", meta: 1 },
        { id: "s2", label: "Two", colour: "#2e7dbd", meta: 2 },
      ],
    },
  ];
}

function labels(sections: SidebarSection[], id: SidebarSection["id"]): string[] {
  const section = sections.find((s) => s.id === id);
  return section ? section.items.map((i) => i.id) : [];
}

describe("sidebarReducer", () => {
  it("renames an item with a trimmed label and returns new objects", () => {
    const before = base();
    const after = sidebarReducer(before, { type: "rename", id: "s1", label: "  Renamed  " });
    expect(after).not.toBe(before);
    expect(after[1]).not.toBe(before[1]);
    expect(after[0]).toBe(before[0]);
    expect(after[1]?.items[0]).toEqual({ id: "s1", label: "Renamed", colour: "#e4572e", meta: 1 });
    expect(before[1]?.items[0]?.label).toBe("One");
  });

  it("ignores empty or whitespace-only rename labels", () => {
    const before = base();
    expect(sidebarReducer(before, { type: "rename", id: "a", label: "" })).toBe(before);
    expect(sidebarReducer(before, { type: "rename", id: "a", label: "   " })).toBe(before);
    expect(before[0]?.items[0]?.label).toBe("Alpha");
  });

  it("ignores rename for an unknown id", () => {
    const before = base();
    expect(sidebarReducer(before, { type: "rename", id: "missing", label: "X" })).toBe(before);
  });

  it("hides an item immutably", () => {
    const before = base();
    const after = sidebarReducer(before, { type: "hide", id: "b" });
    expect(after).not.toBe(before);
    expect(after[0]?.items[1]?.hidden).toBe(true);
    expect(before[0]?.items[1]?.hidden).toBeUndefined();
    expect(after[1]).toBe(before[1]);
    expect(after[0]?.items[0]).toBe(before[0]?.items[0]);
  });

  it("shows a hidden item immutably", () => {
    const hidden = sidebarReducer(base(), { type: "hide", id: "s2" });
    const before = hidden;
    const after = sidebarReducer(before, { type: "show", id: "s2" });
    expect(after).not.toBe(before);
    expect(after[1]?.items[1]?.hidden).toBe(false);
    expect(before[1]?.items[1]?.hidden).toBe(true);
  });

  it("ignores hide and show for unknown ids", () => {
    const before = base();
    expect(sidebarReducer(before, { type: "hide", id: "missing" })).toBe(before);
    expect(sidebarReducer(before, { type: "show", id: "missing" })).toBe(before);
  });

  it("moves an item to the start of its section", () => {
    const before = base();
    const after = sidebarReducer(before, { type: "move", id: "c", beforeId: "a" });
    expect(labels(after, "dashboards")).toEqual(["c", "a", "b"]);
    expect(labels(before, "dashboards")).toEqual(["a", "b", "c"]);
    expect(after[0]).not.toBe(before[0]);
    expect(after[1]).toBe(before[1]);
  });

  it("moves an item to the end with beforeId null", () => {
    const after = sidebarReducer(base(), { type: "move", id: "a", beforeId: null });
    expect(labels(after, "dashboards")).toEqual(["b", "c", "a"]);
  });

  it("moves an item into the middle of its section", () => {
    const after = sidebarReducer(base(), { type: "move", id: "a", beforeId: "c" });
    expect(labels(after, "dashboards")).toEqual(["b", "a", "c"]);
    const after2 = sidebarReducer(base(), { type: "move", id: "c", beforeId: "b" });
    expect(labels(after2, "dashboards")).toEqual(["a", "c", "b"]);
  });

  it("ignores moving an item onto itself", () => {
    const before = base();
    expect(sidebarReducer(before, { type: "move", id: "b", beforeId: "b" })).toBe(before);
  });

  it("returns the same state when a move changes nothing", () => {
    const before = base();
    expect(sidebarReducer(before, { type: "move", id: "a", beforeId: "b" })).toBe(before);
    expect(sidebarReducer(before, { type: "move", id: "c", beforeId: null })).toBe(before);
    expect(sidebarReducer(before, { type: "move", id: "b", beforeId: "c" })).toBe(before);
  });

  it("ignores moves across sections", () => {
    const before = base();
    expect(sidebarReducer(before, { type: "move", id: "a", beforeId: "s2" })).toBe(before);
    expect(sidebarReducer(before, { type: "move", id: "s1", beforeId: "a" })).toBe(before);
    expect(sidebarReducer(before, { type: "move", id: "s1", beforeId: null })).not.toBe(before);
    expect(labels(sidebarReducer(before, { type: "move", id: "s1", beforeId: null }), "spaces")).toEqual([
      "s2",
      "s1",
    ]);
  });

  it("ignores moves with an unknown item or target", () => {
    const before = base();
    expect(sidebarReducer(before, { type: "move", id: "missing", beforeId: "a" })).toBe(before);
    expect(sidebarReducer(before, { type: "move", id: "a", beforeId: "missing" })).toBe(before);
  });
});
