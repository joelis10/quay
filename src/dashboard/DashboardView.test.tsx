import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { Dashboard, Panel } from "../bindings";
import { commands, events } from "../bindings";
import { defaultPanelRows, fixtureNow, FIXTURE_ME, starterDashboard } from "../fixtures/panels";
import { ToastHost } from "../shell/Toast";
import { DashboardView } from "./DashboardView";

vi.mock("../bindings", () => ({
  commands: {
    panelRows: vi.fn(),
    panelJql: vi.fn(),
    tempoConnection: vi.fn(),
    tempoWeek: vi.fn(),
    googleConnection: vi.fn(),
    googleTaskLists: vi.fn(),
    googleTasks: vi.fn(),
    setTaskCompleted: vi.fn(),
    openExternal: vi.fn(),
  },
  events: { cacheChanged: { listen: vi.fn() } },
  PANEL_ROWS_DEFAULT: 10,
  PANEL_ROWS_MAX: 50,
  PANEL_ROWS_SENSIBLE: 25,
}));

const panelRows = vi.mocked(commands.panelRows);
const panelJql = vi.mocked(commands.panelJql);
const tempoConnection = vi.mocked(commands.tempoConnection);
const googleConnection = vi.mocked(commands.googleConnection);
const listen = vi.mocked(events.cacheChanged.listen);

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(fixtureNow);
  panelRows.mockReset();
  panelRows.mockResolvedValue({ status: "ok", data: defaultPanelRows });
  panelJql.mockReset();
  panelJql.mockResolvedValue({ status: "ok", data: "project in (HAL, BRT)" });
  tempoConnection.mockReset();
  tempoConnection.mockResolvedValue({ status: "ok", data: null });
  googleConnection.mockReset();
  googleConnection.mockResolvedValue({ status: "ok", data: null });
  listen.mockReset();
  listen.mockResolvedValue(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("DashboardView", () => {
  it("renders the starter dashboard's 5 panels with widths, accents and placeholders", async () => {
    const { container } = render(
      <DashboardView dashboard={starterDashboard} me={FIXTURE_ME} onSave={vi.fn()} />,
    );
    await flush();
    const content = container.querySelector(".content");
    expect(content?.querySelector(".dash")).not.toBeNull();
    const panels = Array.from(container.querySelectorAll<HTMLElement>(".panel"));
    expect(panels).toHaveLength(5);
    expect(panels.map((panel) => panel.className)).toEqual([
      "panel span-8 rows-2",
      "panel span-4",
      "panel span-4",
      "panel span-8",
      "panel span-4",
    ]);
    expect(panels.map((panel) => panel.style.getPropertyValue("--pc"))).toEqual([
      "#e4572e",
      "#1d6b57",
      "#8a6d3b",
      "#5d6671",
      "#c48a1c",
    ]);
    const titles = panels.map((panel) => panel.querySelector(".panel-h h2")?.textContent);
    expect(titles).toEqual([
      "Client replied",
      "Today in Tempo",
      "New and unassigned",
      "Waiting on client for 3+ days",
      "Notes",
    ]);
    panels.forEach((panel, index) => {
      const labelId = panel.getAttribute("aria-labelledby");
      expect(labelId).toBeTruthy();
      expect(panel.querySelector(`#${labelId}`)?.textContent).toBe(titles[index]);
    });

    await flush();
    expect(panels[1]?.querySelector(".tempo-body")?.textContent).toContain("Not connected");
    expect(panels[4]?.querySelector(".panel-empty span")?.textContent).toBe("Empty");
    expect(panelRows).toHaveBeenCalledTimes(3);
    const firstFilter = starterDashboard.panels[0]?.kind;
    if (firstFilter?.type !== "tickets") throw new Error("expected starter ticket filter");
    expect(panelRows.mock.calls[0]?.[0]).toEqual(firstFilter.filter);
    expect(panelRows.mock.calls[0]?.[1]).toBe(10);
    expect(panels[0]?.querySelectorAll(".row")).toHaveLength(8);
    expect(panels[2]?.querySelector("ul.rows.compact")).not.toBeNull();
    expect(panels[3]?.querySelectorAll(".row")).toHaveLength(8);
    expect(panels[0]?.querySelector(".n")?.textContent).toBe("8");
    expect(panels[0]?.querySelector(".chips")).toBeNull();
    fireEvent.click(within(panels[0] as HTMLElement).getByRole("button", { name: "Filters" }));
    expect(panels[0]?.querySelector(".chips")?.textContent).toContain("Last public reply client");
    expect(panels[0]?.querySelector(".chips")?.textContent).toContain("Status category not Done");
    expect(panels[0]?.querySelector(".chips")?.textContent).toContain("Updated 14 days");
    expect(panels[0]?.querySelector(".chips")?.textContent).toContain("Title \u201cURGENT\u201d first");
  });

  it("wires panel editor saves back into the dashboard", async () => {
    const onSave = vi.fn();
    const { container } = render(
      <DashboardView dashboard={starterDashboard} me={FIXTURE_ME} onSave={onSave} />,
    );
    await flush();
    const firstPanel = container.querySelectorAll<HTMLElement>(".panel")[0];
    if (!firstPanel) throw new Error("missing first panel");
    fireEvent.click(within(firstPanel).getByRole("button", { name: "Filters" }));
    fireEvent.click(within(firstPanel).getByRole("button", { name: "Edit panel" }));
    expect(screen.getByRole("dialog", { name: "Edit panel" })).toBeTruthy();
    await flush();
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Renamed panel" } });
    fireEvent.click(screen.getByRole("button", { name: "Save panel" }));
    expect(onSave).toHaveBeenCalledTimes(1);
    const saved = onSave.mock.calls[0]?.[0] as Dashboard;
    expect(saved.id).toBe("support");
    expect(saved.name).toBe("Support desk");
    expect(saved.panels).toHaveLength(5);
    expect(saved.panels.map((panel) => panel.id)).toEqual(
      starterDashboard.panels.map((panel) => panel.id),
    );
    expect(saved.panels[0]?.title).toBe("Renamed panel");
    expect(saved.panels[1]).toBe(starterDashboard.panels[1]);
    expect(saved.panels[4]).toBe(starterDashboard.panels[4]);
  });

  it("starts every ticket panel expanded in editing mode and resets when it changes", async () => {
    const { container, rerender } = render(
      <DashboardView dashboard={starterDashboard} me={FIXTURE_ME} editing onSave={vi.fn()} />,
    );
    await flush();
    const ticketPanels = Array.from(container.querySelectorAll<HTMLElement>(".panel")).filter(
      (panel) => within(panel).queryByRole("button", { name: "Filters" }) !== null,
    );
    expect(ticketPanels).toHaveLength(3);
    ticketPanels.forEach((panel) => {
      expect(within(panel).getByRole("button", { name: "Filters" }).getAttribute("aria-expanded")).toBe(
        "true",
      );
      expect(panel.querySelector(".chips")).not.toBeNull();
    });

    rerender(
      <DashboardView
        dashboard={starterDashboard}
        me={FIXTURE_ME}
        editing={false}
        onSave={vi.fn()}
      />,
    );
    ticketPanels.forEach((panel) => {
      expect(within(panel).getByRole("button", { name: "Filters" }).getAttribute("aria-expanded")).toBe(
        "false",
      );
      expect(panel.querySelector(".chips")).toBeNull();
    });
  });

  it("applies span-6 and span-12 classes correctly", async () => {
    const make = (id: string, width: Panel["width"], tall: boolean): Panel => ({
      id,
      title: id,
      accent: "#1d6b57",
      width,
      tall,
      kind: { type: "tempoWeek" },
    });
    const dashboard: Dashboard = {
      id: "custom",
      name: "Custom",
      panels: [
        make("half", "half", false),
        make("full", "full", false),
        make("third", "third", false),
        make("two", "twoThirds", true),
        { id: "cal", title: "Calendar", accent: "#0f7c86", width: "half", tall: false, kind: { type: "calendar" } },
      ],
    };
    const { container } = render(
      <DashboardView dashboard={dashboard} me={FIXTURE_ME} onSave={vi.fn()} />,
    );
    await flush();
    const panels = Array.from(container.querySelectorAll<HTMLElement>(".panel"));
    expect(panels.map((panel) => panel.className)).toEqual([
      "panel span-6",
      "panel span-12",
      "panel span-4",
      "panel span-8 rows-2",
      "panel span-6",
    ]);
    expect(
      panels.slice(0, 4).every((panel) => panel.querySelector(".tempo-body")?.textContent?.includes("Not connected")),
    ).toBe(true);
    expect(panels[4]?.querySelector(".panel-empty span")?.textContent).toBe("Not connected");
  });

  it("splits notes into plain-text paragraphs on blank lines", () => {
    const dashboard: Dashboard = {
      id: "notes",
      name: "Notes",
      panels: [
        {
          id: "n",
          title: "Notes",
          accent: "#c48a1c",
          width: "third",
          tall: false,
          kind: { type: "notes", text: "First line.\n\nSecond paragraph.\n\n<b>Not HTML</b>" },
        },
      ],
    };
    const { container } = render(
      <DashboardView dashboard={dashboard} me={FIXTURE_ME} onSave={vi.fn()} />,
    );
    const paragraphs = Array.from(container.querySelectorAll(".notes p")).map((p) => p.textContent);
    expect(paragraphs).toEqual(["First line.", "Second paragraph.", "<b>Not HTML</b>"]);
    expect(container.querySelector(".notes b")).toBeNull();
    expect(container.querySelector(".notes")?.innerHTML).not.toContain("<b>");
  });
});

function EditingHarness({
  initial,
  editing = true,
  onSave = vi.fn(),
  onChange,
  withToast = false,
}: {
  initial: Dashboard;
  editing?: boolean;
  onSave?: (dashboard: Dashboard) => void;
  onChange?: (dashboard: Dashboard) => void;
  withToast?: boolean;
}) {
  const [dashboard, setDashboard] = useState(initial);
  const view = (
    <DashboardView
      dashboard={dashboard}
      me={FIXTURE_ME}
      editing={editing}
      onSave={onSave}
      onChange={(next) => {
        setDashboard(next);
        onChange?.(next);
      }}
    />
  );
  return withToast ? <ToastHost>{view}</ToastHost> : view;
}

const emptyDashboard: Dashboard = { id: "empty", name: "Empty", panels: [] };

describe("DashboardView editing", () => {
  it("shows the edit bar and resize handles, and renames a panel", async () => {
    const { container } = render(<EditingHarness initial={starterDashboard} />);
    await flush();
    const panels = () => Array.from(container.querySelectorAll<HTMLElement>(".panel"));
    const first = panels()[0] as HTMLElement;
    const bar = first.querySelector(".panel-edit") as HTMLElement;
    expect(bar).not.toBeNull();
    expect(within(bar).getByRole("button", { name: "Move Client replied" }).getAttribute("draggable")).toBe("true");
    expect((within(bar).getByLabelText("Panel title") as HTMLInputElement).value).toBe("Client replied");
    expect(within(bar).getByRole("button", { name: "Colour" })).toBeTruthy();
    expect(within(bar).queryByRole("group", { name: "Width" })).toBeNull();
    expect(within(bar).getByRole("button", { name: "Remove Client replied" })).toBeTruthy();
    expect(within(first).getByRole("button", { name: "Resize width of Client replied" })).toBeTruthy();
    expect(within(first).getByRole("button", { name: "Resize height of Client replied" })).toBeTruthy();
    expect(within(first).getByRole("button", { name: "Resize width and height of Client replied" })).toBeTruthy();

    fireEvent.change(within(bar).getByLabelText("Panel title"), { target: { value: "Triaged" } });
    expect(first.querySelector(".panel-h h2")?.textContent).toBe("Triaged");
    expect(within(bar).getByRole("button", { name: "Remove Triaged" })).toBeTruthy();
  });

  it("reorders panels with Alt+Arrow keys on the grip, arrow keys in move mode and announces moves", async () => {
    const { container } = render(<EditingHarness initial={starterDashboard} />);
    await flush();
    const titles = () =>
      Array.from(container.querySelectorAll<HTMLElement>(".panel .panel-h h2")).map(
        (heading) => heading.textContent,
      );
    const before = titles();
    expect(before.slice(0, 2)).toEqual(["Client replied", "Today in Tempo"]);
    const grip = screen.getByRole("button", { name: "Move Client replied" });
    grip.focus();
    fireEvent.keyDown(grip, { key: "ArrowDown", altKey: true });
    await waitFor(() =>
      expect(titles().slice(0, 2)).toEqual(["Today in Tempo", "Client replied"]),
    );
    expect(within(container.querySelector(".sr") as HTMLElement).getByText(/Moved Client replied to position 2 of 5/)).toBeTruthy();
    await waitFor(() =>
      expect(document.activeElement?.getAttribute("aria-label")).toBe("Move Client replied"),
    );

    const movedGrip = screen.getByRole("button", { name: "Move Client replied" });
    fireEvent.keyDown(movedGrip, { key: "Enter" });
    expect(movedGrip.getAttribute("aria-pressed")).toBe("true");
    fireEvent.keyDown(movedGrip, { key: "ArrowUp" });
    await waitFor(() =>
      expect(titles().slice(0, 2)).toEqual(["Client replied", "Today in Tempo"]),
    );
    expect(container.querySelector(".panel-edit .grip")?.getAttribute("aria-pressed")).toBe("true");
    fireEvent.keyDown(container.querySelector(".panel-edit .grip") as HTMLElement, { key: "Escape" });
    expect(container.querySelector(".panel-edit .grip")?.getAttribute("aria-pressed")).toBe("false");
  });

  it("removes a panel and restores it in place with Undo", async () => {
    const { container } = render(<EditingHarness initial={starterDashboard} withToast />);
    await flush();
    const titles = () =>
      Array.from(container.querySelectorAll<HTMLElement>(".panel .panel-h h2")).map(
        (heading) => heading.textContent,
      );
    fireEvent.click(screen.getByRole("button", { name: "Remove Client replied" }));
    expect(titles()).not.toContain("Client replied");
    expect(container.querySelectorAll(".panel")).toHaveLength(4);
    const toast = container.ownerDocument.querySelector(".toast") as HTMLElement | null;
    expect(toast?.textContent).toContain("Removed “Client replied”");
    fireEvent.click(within(toast as HTMLElement).getByRole("button", { name: "Undo" }));
    expect(titles()[0]).toBe("Client replied");
    expect(container.querySelectorAll(".panel")).toHaveLength(5);
  });

  it("opens the menu with Calendar parked and adds every panel type", async () => {
    const { container } = render(<EditingHarness initial={emptyDashboard} withToast />);
    await flush();
    const add = async (label: RegExp) => {
      fireEvent.click(screen.getByRole("button", { name: "Add panel" }));
      fireEvent.click(screen.getByRole("menuitem", { name: label }));
    };

    fireEvent.click(screen.getByRole("button", { name: "Add panel" }));
    expect(screen.getByRole("menuitem", { name: /Calendar/ }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByText("Can't connect yet in this Workspace")).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitem", { name: /Notes/ }));
    await flush();

    await add(/Today in Tempo/);
    await flush();
    await add(/Week in Tempo/);
    await flush();
    await add(/Google Tasks/);
    await flush();
    await add(/Ticket list/);
    await flush();

    const panels = Array.from(container.querySelectorAll<HTMLElement>(".panel"));
    expect(panels.map((panel) => panel.querySelector(".panel-h h2")?.textContent)).toEqual([
      "Notes",
      "Today in Tempo",
      "Week in Tempo",
      "Google Tasks",
      "New ticket list",
    ]);
    expect(panels[0]?.querySelector("textarea[aria-label='Notes']")).not.toBeNull();
    expect(panels[1]?.querySelector(".tempo-body")?.textContent).toContain("Not connected");
    expect(panels[2]?.querySelector(".tempo-body")?.textContent).toContain("Not connected");
    expect(panels[3]?.querySelector(".tasks-empty")?.textContent).toContain("Not connected");
    expect(screen.getByRole("dialog", { name: "Edit panel" })).toBeTruthy();
    fireEvent.click(within(screen.getByRole("dialog", { name: "Edit panel" })).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog", { name: "Edit panel" })).toBeNull();
  });

  it("drags a panel by its grip and shows the drop position", async () => {
    const { container } = render(<EditingHarness initial={starterDashboard} />);
    await flush();
    const titles = () =>
      Array.from(container.querySelectorAll<HTMLElement>(".panel .panel-h h2")).map(
        (heading) => heading.textContent,
      );
    const panels = () => Array.from(container.querySelectorAll<HTMLElement>(".panel"));
    const transfer = {
      effectAllowed: "",
      dropEffect: "",
      setData: vi.fn(),
      setDragImage: vi.fn(),
    };
    const original = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      if (this.classList.contains("dash")) {
        return { left: 0, top: 0, width: 1200, height: 800, right: 1200, bottom: 800, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
      }
      if (this.classList.contains("panel")) {
        return { left: 400, top: 0, width: 400, height: 200, right: 800, bottom: 200, x: 400, y: 0, toJSON: () => ({}) } as DOMRect;
      }
      return original.call(this);
    };
    try {
      const grip = screen.getByRole("button", { name: "Move Client replied" });
      fireEvent.dragStart(grip, { dataTransfer: transfer });
      await waitFor(() => expect(panels()[0]?.classList.contains("moving")).toBe(true));
      const target = panels()[1] as HTMLElement;
      const fireDrag = (el: Element, type: string) => {
        const event = new Event(type, { bubbles: true, cancelable: true });
        Object.assign(event, { dataTransfer: transfer, clientX: 750 });
        fireEvent(el, event);
      };
      fireDrag(target, "dragover");
      expect(target.classList.contains("drop-target")).toBe(true);
      expect(target.classList.contains("drop-after")).toBe(true);
      fireDrag(target, "drop");
      await waitFor(() =>
        expect(titles().slice(0, 2)).toEqual(["Today in Tempo", "Client replied"]),
      );
    } finally {
      HTMLElement.prototype.getBoundingClientRect = original;
    }
  });

  it("edits notes in place and saves them after a pause outside dashboard edit mode", async () => {
    vi.useFakeTimers();
    try {
      const onSave = vi.fn();
      const { container } = render(
        <EditingHarness initial={starterDashboard} editing={false} onSave={onSave} />,
      );
      const notePanel = Array.from(container.querySelectorAll<HTMLElement>(".panel")).find(
        (panel) => panel.querySelector(".panel-h h2")?.textContent === "Notes",
      ) as HTMLElement;
      expect(notePanel.querySelector(".notes p")).toBeNull();
      fireEvent.click(within(notePanel).getByRole("button", { name: "Edit" }));
      const input = within(notePanel).getByLabelText("Notes") as HTMLTextAreaElement;
      fireEvent.change(input, { target: { value: "Call the depot before Friday." } });
      expect(onSave).not.toHaveBeenCalled();
      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(onSave).toHaveBeenCalledTimes(1);
      const saved = onSave.mock.calls[0]?.[0] as Dashboard;
      const notes = saved.panels.find((panel) => panel.id === "notes");
      expect(notes?.kind.type === "notes" ? notes.kind.text : "").toBe(
        "Call the depot before Friday.",
      );
      fireEvent.click(within(notePanel).getByRole("button", { name: "Done" }));
      expect(within(notePanel).getByRole("button", { name: "Edit" })).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });
});

function firePointer(
  el: Element | Node | Window | Document,
  type: string,
  props: Record<string, unknown> = {},
) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(event, { pointerId: 1, button: 0, clientX: 0, clientY: 0, ...props });
  fireEvent(el, event);
}

function mockPanelRects(panelWidth: number, panelHeight: number) {
  const original = HTMLElement.prototype.getBoundingClientRect;
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    if (this.classList.contains("dash")) {
      return { left: 0, top: 0, width: 1200, height: 900, right: 1200, bottom: 900, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    }
    if (this.classList.contains("panel")) {
      const height = this.style.height ? Number.parseFloat(this.style.height) : panelHeight;
      return { left: 0, top: 0, width: panelWidth, height, right: panelWidth, bottom: height, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    }
    return { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
  };
  return () => {
    HTMLElement.prototype.getBoundingClientRect = original;
  };
}

describe("DashboardView resizing", () => {
  it("drags the right edge to a snapped width with a live preview and commits on release", async () => {
    const restore = mockPanelRects(795, 220);
    try {
      const { container } = render(<EditingHarness initial={starterDashboard} />);
      await flush();
      const panel = () => container.querySelector<HTMLElement>(".panel") as HTMLElement;
      const handle = screen.getByRole("button", { name: "Resize width of Client replied" });
      firePointer(handle, "pointerdown", { clientX: 795, clientY: 100 });
      expect(document.body.classList.contains("resizing-panel")).toBe(true);
      firePointer(window, "pointermove", { clientX: 595, clientY: 100 });
      const preview = document.body.querySelector(".panel-resize-preview") as HTMLElement | null;
      expect(preview).not.toBeNull();
      expect(preview?.textContent).toBe("½");
      expect(document.body.querySelector(".panel-resize-label")?.textContent).toBe("½");
      expect(Number.parseFloat(preview?.style.width ?? "0")).toBeCloseTo(592, 0);
      expect(panel().className).toContain("span-8");

      firePointer(window, "pointerup", { clientX: 595, clientY: 100 });
      expect(document.body.querySelector(".panel-resize-preview")).toBeNull();
      expect(document.body.classList.contains("resizing-panel")).toBe(false);
      expect(panel().className).toBe("panel span-6");
      expect(panel().querySelector(".panel-h h2")?.textContent).toBe("Client replied");
    } finally {
      restore();
    }
  });

  it("resizes height by pointer, snaps to steps, cancels with Escape and fits content", async () => {
    const restore = mockPanelRects(795, 320);
    try {
      const { container } = render(<EditingHarness initial={starterDashboard} />);
      await flush();
      const panel = () => container.querySelector<HTMLElement>(".panel") as HTMLElement;
      const bottom = () => screen.getByRole("button", { name: "Resize height of Client replied" });

      firePointer(bottom(), "pointerdown", { clientX: 100, clientY: 320 });
      firePointer(window, "pointermove", { clientX: 100, clientY: 420 });
      expect(document.body.querySelector(".panel-resize-label")?.textContent).toBe("440 px");
      firePointer(window, "pointerup", { clientX: 100, clientY: 420 });
      expect(panel().style.height).toBe("440px");
      expect(panel().className).toContain("fixed-height");
      fireEvent.click(screen.getByRole("button", { name: "Fit" }));
      expect(panel().style.height).toBe("");
      expect(screen.queryByRole("button", { name: "Fit" })).toBeNull();

      firePointer(bottom(), "pointerdown", { clientX: 100, clientY: 320 });
      firePointer(window, "pointermove", { clientX: 100, clientY: 420 });
      firePointer(window, "pointerup", { clientX: 100, clientY: 420 });
      expect(panel().style.height).toBe("440px");

      firePointer(bottom(), "pointerdown", { clientX: 100, clientY: 440 });
      firePointer(window, "pointermove", { clientX: 100, clientY: 540 });
      expect(document.body.querySelector(".panel-resize-preview")).not.toBeNull();
      fireEvent.keyDown(window, { key: "Escape" });
      expect(document.body.querySelector(".panel-resize-preview")).toBeNull();
      expect(panel().style.height).toBe("440px");
      expect(document.body.classList.contains("resizing-panel")).toBe(false);

      fireEvent.doubleClick(bottom());
      expect(panel().style.height).toBe("");
      expect(panel().className).not.toContain("fixed-height");
      expect(screen.queryByRole("button", { name: "Fit" })).toBeNull();
    } finally {
      restore();
    }
  });

  it("steps width and height from the keyboard, snaps and announces the result", async () => {
    const restore = mockPanelRects(795, 300);
    try {
      const { container } = render(<EditingHarness initial={starterDashboard} />);
      await flush();
      const panel = () => container.querySelector<HTMLElement>(".panel") as HTMLElement;
      const announcement = () => container.querySelector(".sr")?.textContent;
      const right = screen.getByRole("button", { name: "Resize width of Client replied" });
      fireEvent.keyDown(right, { key: "ArrowLeft" });
      expect(panel().className).toBe("panel span-6");
      expect(announcement()).toBe("Resized Client replied to width ½");
      fireEvent.keyDown(right, { key: "ArrowLeft" });
      expect(panel().className).toBe("panel span-4");
      fireEvent.keyDown(right, { key: "ArrowLeft" });
      expect(announcement()).toBe("Client replied is already at the narrowest width");
      fireEvent.keyDown(right, { key: "ArrowRight" });
      expect(panel().className).toBe("panel span-6");

      const bottom = screen.getByRole("button", { name: "Resize height of Client replied" });
      fireEvent.keyDown(bottom, { key: "ArrowDown" });
      expect(panel().style.height).toBe("360px");
      expect(announcement()).toBe("Resized Client replied to height 360 px");
      fireEvent.keyDown(bottom, { key: "ArrowUp" });
      expect(panel().style.height).toBe("320px");
      fireEvent.keyDown(bottom, { key: "Delete" });
      expect(panel().style.height).toBe("");
      expect(announcement()).toBe("Resized Client replied to fit content");
    } finally {
      restore();
    }
  });

  it("resizes from the left edge when the panel is not in the first column", async () => {
    const original = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      if (this.classList.contains("dash")) {
        return { left: 0, top: 0, width: 1200, height: 900, right: 1200, bottom: 900, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
      }
      if (this.dataset.panelId === "tempo-today") {
        return { left: 400, top: 0, width: 389, height: 220, right: 789, bottom: 220, x: 400, y: 0, toJSON: () => ({}) } as DOMRect;
      }
      if (this.classList.contains("panel")) {
        const height = this.style.height ? Number.parseFloat(this.style.height) : 220;
        return { left: 0, top: 0, width: 795, height, right: 795, bottom: height, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
      }
      return original.call(this);
    };
    try {
      const { container } = render(<EditingHarness initial={starterDashboard} />);
      await flush();
      const handle = await screen.findByRole("button", {
        name: "Resize width of Today in Tempo from the left",
      });
      firePointer(handle, "pointerdown", { clientX: 400, clientY: 100 });
      firePointer(window, "pointermove", { clientX: 250, clientY: 100 });
      const preview = document.body.querySelector(".panel-resize-preview") as HTMLElement | null;
      expect(preview?.textContent).toBe("½");
      expect(Number.parseFloat(preview?.style.left ?? "0")).toBeCloseTo(197, 0);
      firePointer(window, "pointerup", { clientX: 250, clientY: 100 });
      const panel = container.querySelector<HTMLElement>('[data-panel-id="tempo-today"]') as HTMLElement;
      expect(panel.className).toBe("panel span-6");
    } finally {
      HTMLElement.prototype.getBoundingClientRect = original;
    }
  });

  it("resizes width and height together from the corner handle", async () => {
    const restore = mockPanelRects(795, 220);
    try {
      const { container } = render(<EditingHarness initial={starterDashboard} />);
      await flush();
      const panel = () => container.querySelector<HTMLElement>(".panel") as HTMLElement;
      const corner = screen.getByRole("button", { name: "Resize width and height of Client replied" });
      firePointer(corner, "pointerdown", { clientX: 795, clientY: 220 });
      firePointer(window, "pointermove", { clientX: 1195, clientY: 540 });
      expect(document.body.querySelector(".panel-resize-label")?.textContent).toBe("Full · 560 px");
      firePointer(window, "pointerup", { clientX: 1195, clientY: 540 });
      expect(panel().className).toContain("span-12");
      expect(panel().style.height).toBe("560px");
    } finally {
      restore();
    }
  });
});
