import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import type { Dashboard, SpaceSummary } from "../bindings";
import {
  applySidebarAction,
  buildSections,
  emptyOverlay,
  reorderSection,
  setHidden,
  type SidebarOverlay,
} from "./liveSidebar";
import { Sidebar } from "./Sidebar";

const dashboards: Dashboard[] = [
  { id: "support", name: "Support desk", panels: [] },
  { id: "sprint", name: "Platform sprint", panels: [] },
];

function summary(
  key: string,
  name: string,
  colour: string,
  count: number | null,
): SpaceSummary {
  return { space: { id: key, key, name }, colour, source: "logo", count };
}

const spaces: SpaceSummary[] = [
  summary("OKA", "Okapi Studio", "#5f8a2a", null),
  summary("HAL", "Halden Logistics", "#e4572e", 3),
  summary("BRT", "Brightwell Foods", "#2e7dbd", 7),
  summary("INT", "Internal", "#6b7480", 0),
];

describe("buildSections", () => {
  it("builds Dashboards, sorted Spaces and Time without Filters", () => {
    const sections = buildSections(dashboards, spaces, emptyOverlay);
    expect(sections.map((s) => s.title)).toEqual(["Dashboards", "Spaces", "Time"]);
    expect(sections.map((s) => s.id)).toEqual(["dashboards", "spaces", "time"]);

    const dash = sections[0]?.items ?? [];
    expect(dash).toEqual([
      { id: "dash:support", label: "Support desk", icon: "grid", dashboardIcon: "grid" },
      { id: "dash:sprint", label: "Platform sprint", icon: "grid", dashboardIcon: "grid" },
    ]);

    const spaceItems = sections[1]?.items ?? [];
    expect(spaceItems.map((i) => i.id)).toEqual([
      "space:BRT",
      "space:HAL",
      "space:INT",
      "space:OKA",
    ]);
    expect(spaceItems[0]).toMatchObject({
      label: "Brightwell Foods",
      spaceKey: "BRT",
      colour: "#2e7dbd",
      meta: 7,
    });
    expect(spaceItems[2]?.meta).toBeUndefined(); // zero counts are hidden
    expect(spaceItems[3]?.meta).toBe("loading");

    const time = sections[2]?.items ?? [];
    expect(time).toEqual([{ id: "timesheet", label: "Timesheet", icon: "clock" }]);
    expect(time[0]?.meta).toBeUndefined();
  });

  it("uses each dashboard's icon and falls back to grid for unknown ones", () => {
    const sections = buildSections(
      [
        { id: "one", name: "One", icon: "rocket", panels: [] },
        { id: "two", name: "Two", icon: "calendar", panels: [] },
        { id: "three", name: "Three", panels: [] },
        { id: "four", name: "Four", icon: "mystery", panels: [] },
      ],
      spaces,
      emptyOverlay,
    );
    const dash = sections[0]?.items ?? [];
    expect(dash.map((item) => item.icon)).toEqual(["rocket", "cal", "grid", "grid"]);
    expect(dash.map((item) => item.dashboardIcon)).toEqual(["rocket", "calendar", "grid", "grid"]);
  });

  it("puts today's logged total on the Timesheet item when available", () => {
    const sections = buildSections(dashboards, spaces, emptyOverlay, "5h 45m");
    expect(sections[2]?.items[0]).toEqual({
      id: "timesheet",
      label: "Timesheet",
      icon: "clock",
      meta: "5h 45m",
    });
    expect(buildSections(dashboards, spaces, emptyOverlay)[2]?.items[0]?.meta).toBeUndefined();
    expect(buildSections(dashboards, spaces, emptyOverlay, "")[2]?.items[0]?.meta).toBeUndefined();
  });

  it("renders a spinner in the meta slot for a Space count still loading", () => {
    const sections = buildSections(dashboards, spaces, emptyOverlay);
    const { container } = render(
      <Sidebar
        sections={sections}
        activeId="dash:support"
        platform="macos"
        onSelect={() => {}}
        onAction={() => {}}
        onSearch={() => {}}
      />,
    );
    const oka = container.querySelector('[data-id="space:OKA"]');
    expect(oka?.querySelector(".meta .spin")).not.toBeNull();
    expect(container.querySelector('[data-id="space:BRT"] .meta')?.textContent).toBe("7");
    expect(container.querySelector('[data-id="timesheet"] .meta')).toBeNull();
  });
});

describe("applySidebarAction overlay", () => {
  it("renames and applies labels on rebuild", () => {
    const before = buildSections(dashboards, spaces, emptyOverlay);
    const overlay = applySidebarAction(emptyOverlay, { type: "rename", id: "space:HAL", label: "  Halden group  " }, before);
    expect(overlay.labels["space:HAL"]).toBe("Halden group");
    expect(emptyOverlay.labels).toEqual({});
    const after = buildSections(dashboards, spaces, overlay);
    expect(after[1]?.items.find((i) => i.id === "space:HAL")?.label).toBe("Halden group");
    expect(applySidebarAction(overlay, { type: "rename", id: "space:HAL", label: "   " }, before)).toBe(overlay);
  });

  it("hides and shows items", () => {
    const sections = buildSections(dashboards, spaces, emptyOverlay);
    const hidden = applySidebarAction(emptyOverlay, { type: "hide", id: "dash:sprint" }, sections);
    expect(hidden.hidden).toEqual(["dash:sprint"]);
    expect(applySidebarAction(hidden, { type: "hide", id: "dash:sprint" }, sections)).toBe(hidden);
    const rebuilt = buildSections(dashboards, spaces, hidden);
    expect(rebuilt[0]?.items.find((i) => i.id === "dash:sprint")?.hidden).toBe(true);
    expect(emptyOverlay.hidden).toEqual([]);

    const shown = applySidebarAction(hidden, { type: "show", id: "dash:sprint" }, sections);
    expect(shown.hidden).toEqual([]);
    expect(buildSections(dashboards, spaces, shown)[0]?.items.find((i) => i.id === "dash:sprint")?.hidden).toBeUndefined();
  });

  it("moves items before another item or to the end", () => {
    const sections = buildSections(dashboards, spaces, emptyOverlay);
    const moved = applySidebarAction(
      emptyOverlay,
      { type: "move", id: "space:OKA", beforeId: "space:BRT" },
      sections,
    );
    expect(moved.order.spaces).toEqual([
      "space:OKA",
      "space:BRT",
      "space:HAL",
      "space:INT",
    ]);
    const rebuilt = buildSections(dashboards, spaces, moved);
    expect(rebuilt[1]?.items.map((i) => i.id)).toEqual([
      "space:OKA",
      "space:BRT",
      "space:HAL",
      "space:INT",
    ]);

    const end = applySidebarAction(moved, { type: "move", id: "space:OKA", beforeId: null }, rebuilt);
    expect(end.order.spaces).toEqual([
      "space:BRT",
      "space:HAL",
      "space:INT",
      "space:OKA",
    ]);
    expect(buildSections(dashboards, spaces, end)[1]?.items.map((i) => i.id)).toEqual([
      "space:BRT",
      "space:HAL",
      "space:INT",
      "space:OKA",
    ]);
  });

  it("applies all stored changes together", () => {
    const overlay: SidebarOverlay = {
      order: { spaces: ["space:OKA", "space:HAL"] },
      hidden: ["space:INT"],
      labels: { "space:BRT": "Brightwell" },
    };
    const sections = buildSections(dashboards, spaces, overlay);
    expect(sections[1]?.items.map((i) => i.id)).toEqual([
      "space:OKA",
      "space:HAL",
      "space:BRT",
      "space:INT",
    ]);
    expect(sections[1]?.items.find((i) => i.id === "space:BRT")?.label).toBe("Brightwell");
    expect(sections[1]?.items.find((i) => i.id === "space:INT")?.hidden).toBe(true);
  });

  it("appends newly seen Spaces and drops removed Spaces", () => {
    const overlay: SidebarOverlay = { order: { spaces: ["space:BRT"] }, hidden: [], labels: {} };
    const changed = [
      summary("NTH", "Northwind Traders", "#2b59c3", 1),
      summary("BRT", "Brightwell Foods", "#2e7dbd", 7),
      summary("ZZZ", "Zephyr Labs", "#0f7c86", 2),
    ];
    const sections = buildSections(dashboards, changed, overlay);
    expect(sections[1]?.items.map((i) => i.id)).toEqual([
      "space:BRT",
      "space:NTH",
      "space:ZZZ",
    ]);
    expect(sections[1]?.items.some((i) => i.id === "space:HAL")).toBe(false);
  });

  it("ignores moves of unknown items or onto unknown or same targets", () => {
    const sections = buildSections(dashboards, spaces, emptyOverlay);
    expect(applySidebarAction(emptyOverlay, { type: "move", id: "missing", beforeId: null }, sections)).toBe(
      emptyOverlay,
    );
    expect(
      applySidebarAction(emptyOverlay, { type: "move", id: "space:HAL", beforeId: "space:HAL" }, sections),
    ).toBe(emptyOverlay);
    expect(
      applySidebarAction(emptyOverlay, { type: "move", id: "space:HAL", beforeId: "dash:support" }, sections),
    ).toBe(emptyOverlay);
    expect(applySidebarAction(emptyOverlay, { type: "show", id: "space:HAL" }, sections)).toBe(emptyOverlay);
  });
});

describe("bulk overlay helpers", () => {
  it("hides and shows multiple ids without touching dashboards, labels or unknown ids", () => {
    const overlay: SidebarOverlay = {
      order: { dashboards: ["dash:sprint", "dash:support"], spaces: ["space:BRT", "space:HAL"] },
      hidden: ["dash:sprint", "space:GONE"],
      labels: { "space:HAL": "Halden group" },
    };
    const hidden = setHidden(overlay, ["space:HAL", "space:BRT", "space:HAL"], true);
    expect(hidden.hidden).toEqual(["dash:sprint", "space:GONE", "space:HAL", "space:BRT"]);
    expect(hidden.order).toBe(overlay.order);
    expect(hidden.labels).toBe(overlay.labels);
    expect(hidden.hidden).toEqual([...new Set(hidden.hidden)]);
    expect(setHidden(hidden, ["space:HAL", "space:BRT"], true)).toBe(hidden);

    const shown = setHidden(hidden, ["space:HAL", "space:GONE"], false);
    expect(shown.hidden).toEqual(["dash:sprint", "space:BRT"]);
    expect(shown.order).toBe(overlay.order);
    expect(shown.labels).toBe(overlay.labels);
    expect(setHidden(shown, ["space:HAL"], false)).toBe(shown);
  });

  it("keeps existing hidden ids unique and tolerates missing fields", () => {
    const overlay = {
      order: {},
      hidden: ["space:HAL", "space:HAL", "dash:sprint"],
      labels: {},
    };
    expect(setHidden(overlay, [], true).hidden).toEqual(["space:HAL", "dash:sprint"]);
    const minimal = { hidden: ["space:HAL"] } as unknown as SidebarOverlay;
    expect(setHidden(minimal, ["space:BRT"], true)).toEqual({
      hidden: ["space:HAL", "space:BRT"],
      order: {},
      labels: {},
    });
  });

  it("reorders a section while preserving other sections, labels and hidden ids", () => {
    const overlay: SidebarOverlay = {
      order: { dashboards: ["dash:sprint", "dash:support"], spaces: ["space:HAL"] },
      hidden: ["dash:sprint", "space:GONE"],
      labels: { "space:HAL": "Halden group" },
    };
    const reordered = reorderSection(overlay, "spaces", [
      "space:BRT",
      "space:HAL",
      "space:BRT",
      "space:OKA",
    ]);
    expect(reordered.order).toEqual({
      dashboards: ["dash:sprint", "dash:support"],
      spaces: ["space:BRT", "space:HAL", "space:OKA"],
    });
    expect(reordered.hidden).toBe(overlay.hidden);
    expect(reordered.labels).toBe(overlay.labels);
    expect(reordered.order.dashboards).toBe(overlay.order.dashboards);
    expect(reorderSection(reordered, "spaces", ["space:BRT", "space:HAL", "space:OKA"])).toBe(reordered);
  });

  it("rebuilds the spaces section in the stored order even when hidden Spaces are gone", () => {
    const overlay: SidebarOverlay = {
      order: { spaces: ["space:GONE", "space:OKA", "space:HAL"] },
      hidden: ["space:GONE", "space:HAL"],
      labels: {},
    };
    const sections = buildSections(dashboards, spaces, overlay);
    expect(sections[1]?.items.map((item) => item.id)).toEqual([
      "space:OKA",
      "space:HAL",
      "space:BRT",
      "space:INT",
    ]);
    expect(sections[1]?.items.find((item) => item.id === "space:HAL")?.hidden).toBe(true);
  });
});

describe("live sidebar in Sidebar", () => {
  it("renders dashboard names from saved dashboards and Space labels from the overlay", () => {
    const sections = buildSections(dashboards, spaces, {
      ...emptyOverlay,
      labels: { "dash:support": "Desk", "space:HAL": "Halden group" },
    });
    render(
      <Sidebar
        sections={sections}
        activeId="dash:support"
        platform="linux"
        onSelect={vi.fn()}
        onAction={vi.fn()}
        onSearch={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "Support desk" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Desk" })).toBeNull();
    expect(screen.getByRole("button", { name: /Halden group/ })).toBeTruthy();
  });
});
