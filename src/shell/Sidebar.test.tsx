import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import type { Platform } from "../bindings";
import { defaultSidebar, worstSidebar } from "../fixtures/sidebar";
import { Sidebar } from "./Sidebar";

vi.mock("../bindings", () => ({
  commands: { appInfo: vi.fn() },
}));

function renderSidebar(overrides: Partial<ComponentProps<typeof Sidebar>> = {}) {
  const onSelect = vi.fn();
  const onAction = vi.fn();
  const onSearch = vi.fn();
  const props: ComponentProps<typeof Sidebar> = {
    sections: defaultSidebar,
    activeId: "dash-support",
    platform: "macos" as Platform,
    onSelect,
    onAction,
    onSearch,
    ...overrides,
  };
  const utils = render(<Sidebar {...props} />);
  return { ...utils, onSelect, onAction, onSearch, props };
}

function itemEl(id: string): HTMLElement {
  const el = document.querySelector<HTMLElement>(`[data-id="${id}"]`);
  if (!el) throw new Error(`missing item ${id}`);
  return el;
}

function advance(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("Sidebar rendering", () => {
  it("renders sections, icons, spaces, counts and the footer", () => {
    const { container } = renderSidebar();
    expect(container.querySelector(".traffic")).toBeNull();
    expect(container.querySelector(".sidebar")?.firstElementChild?.classList.contains("side-top")).toBe(true);
    expect(screen.getByRole("navigation", { name: "Sidebar" })).toBeTruthy();

    const titles = Array.from(container.querySelectorAll(".side-sec h2 > span")).map((n) => n.textContent);
    expect(titles).toEqual(["Dashboards", "Spaces", "Filters", "Time"]);

    const add = container.querySelector('.side-sec[data-sec="spaces"] .side-add');
    expect(add?.getAttribute("title")).toBe("Add to Spaces");
    expect(add?.querySelector("svg.ico")).not.toBeNull();

    expect(screen.getByText("5h 45m")).toBeTruthy();
    expect(screen.getByText("Show 6 hidden")).toBeTruthy();

    const dash = itemEl("dash-support");
    expect(dash.tagName).toBe("BUTTON");
    expect(dash.classList.contains("active")).toBe(true);
    expect(dash.getAttribute("draggable")).toBe("true");
    expect(dash.querySelector(".label")?.textContent).toBe("Support desk");
    expect(dash.querySelector("svg.ico")).not.toBeNull();
    expect(dash.querySelector(".meta")).toBeNull();

    const dashSprint = itemEl("dash-sprint");
    expect(dashSprint.classList.contains("active")).toBe(false);
    expect(dashSprint.classList.contains("spc")).toBe(false);

    expect(itemEl("f-replied").querySelector(".meta")?.textContent).toBe("8");
    expect(itemEl("tempo").querySelector(".meta")?.textContent).toBe("5h 45m");

    expect(screen.getByRole("button", { name: "Settings" }).querySelector("svg.ico")).not.toBeNull();
  });

  it("gives Spaces --c, a swatch and the spc class", () => {
    renderSidebar({ activeId: "sp-hal" });
    const hal = itemEl("sp-hal");
    expect(hal.classList.contains("spc")).toBe(true);
    expect(hal.classList.contains("active")).toBe(true);
    expect(hal.style.getPropertyValue("--c")).toBe("#e4572e");
    const swatch = hal.querySelector<HTMLElement>(".swatch");
    expect(swatch).not.toBeNull();
    expect(swatch?.style.getPropertyValue("--c")).toBe("#e4572e");
    expect(hal.querySelector("svg.ico")).toBeNull();

    const br = itemEl("sp-brt");
    expect(br.style.getPropertyValue("--c")).toBe("#2e7dbd");
  });

  it("caps large counts at 999+ and renders the worst-case fixture", () => {
    renderSidebar({ sections: worstSidebar });
    expect(screen.getAllByText("999+").length).toBe(2);
    expect(itemEl("sp-brt").querySelector(".meta")?.textContent).toBe("999+");
    expect(screen.getByText("Show 38 hidden")).toBeTruthy();
    expect(itemEl("tempo").querySelector(".meta")?.textContent).toBe("11h 05m");
    expect(screen.getByText("Platform sprint 47: payments, onboarding and the scanner rollout")).toBeTruthy();
  });

  it("shows the platform shortcut label", () => {
    const { rerender, props } = renderSidebar({ platform: "linux" });
    const kbd = document.querySelector(".side-search kbd");
    expect(kbd?.textContent).toBe("Ctrl+K");
    expect(document.querySelector(".side-search")?.textContent).toContain("Jump to ticket or Space");

    rerender(<Sidebar {...props} platform="macos" />);
    expect(document.querySelector(".side-search kbd")?.textContent).toBe("\u2318K");
  });

  it("calls onSearch when the search button is clicked", () => {
    const { onSearch } = renderSidebar();
    fireEvent.click(document.querySelector(".side-search") as HTMLElement);
    expect(onSearch).toHaveBeenCalledTimes(1);
  });
});

describe("Sidebar selection and rename", () => {
  it("selects on the click, without waiting", () => {
    const { onSelect } = renderSidebar();
    fireEvent.click(itemEl("sp-hal"));
    expect(onSelect).toHaveBeenCalledWith("sp-hal");
  });

  it("keeps Settings active for any settings section and stays on it when clicked", () => {
    for (const activeId of ["settings", "settings:spaces", "settings:tickets"]) {
      const { onSelect, unmount } = renderSidebar({ activeId });
      const settings = screen.getByRole("button", { name: "Settings" });
      expect(settings.classList.contains("active")).toBe(true);
      fireEvent.click(settings);
      advance(230);
      expect(onSelect).toHaveBeenCalledWith(activeId);
      unmount();
    }
  });

  it("selects the default Settings location when clicked from another screen", () => {
    const { onSelect } = renderSidebar({ activeId: "dash-support" });
    const settings = screen.getByRole("button", { name: "Settings" });
    expect(settings.classList.contains("active")).toBe(false);
    fireEvent.click(settings);
    advance(230);
    expect(onSelect).toHaveBeenCalledWith("settings");
  });

  it("selects once and starts renaming on a double-click", () => {
    const { onSelect } = renderSidebar();
    const item = itemEl("sp-hal");
    fireEvent.click(item, { detail: 1 });
    fireEvent.click(item, { detail: 2 });
    fireEvent.doubleClick(item);
    advance(500);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith("sp-hal");
    const input = screen.getByRole("textbox") as HTMLInputElement;
    expect(input.value).toBe("Halden Logistics");
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe("Halden Logistics".length);
    expect(document.activeElement).toBe(input);
    expect(itemEl("sp-hal").tagName).toBe("DIV");
    expect(itemEl("sp-hal").querySelector(".swatch")).not.toBeNull();
  });

  it("commits trimmed text on Enter", () => {
    const { onAction } = renderSidebar();
    fireEvent.doubleClick(itemEl("sp-hal"));
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "  Halden Group  " } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onAction).toHaveBeenCalledWith({ type: "rename", id: "sp-hal", label: "Halden Group" });
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByText("Halden Logistics")).toBeTruthy();
  });

  it("commits on blur", () => {
    const { onAction } = renderSidebar();
    fireEvent.doubleClick(itemEl("dash-sprint"));
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "Sprint board" } });
    fireEvent.blur(input);
    expect(onAction).toHaveBeenCalledWith({ type: "rename", id: "dash-sprint", label: "Sprint board" });
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("cancels on Escape without dispatching", () => {
    const { onAction, onSelect } = renderSidebar();
    fireEvent.doubleClick(itemEl("dash-sprint"));
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "Nope" } });
    fireEvent.keyDown(input, { key: "Escape" });
    advance(500);
    expect(onAction).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByText("Platform sprint")).toBeTruthy();
  });

  it("ignores an empty label", () => {
    const { onAction } = renderSidebar();
    fireEvent.doubleClick(itemEl("dash-sprint"));
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "   " } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onAction).not.toHaveBeenCalled();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByText("Platform sprint")).toBeTruthy();
  });

  it("starts renaming with F2 or Enter on a focused item", () => {
    const { onSelect } = renderSidebar();
    const item = itemEl("dash-sprint");
    item.focus();
    fireEvent.keyDown(item, { key: "F2" });
    expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("Platform sprint");
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" });

    const again = itemEl("dash-sprint");
    again.focus();
    fireEvent.keyDown(again, { key: "Enter" });
    expect(screen.getByRole("textbox")).toBeTruthy();
    advance(500);
    expect(onSelect).not.toHaveBeenCalled();
  });
});

describe("Sidebar context menu", () => {
  it("opens on right-click with the expected items and disabled placeholders", () => {
    renderSidebar();
    fireEvent.contextMenu(itemEl("sp-hal"), { clientX: 100, clientY: 120 });
    const menu = screen.getByRole("menu");
    const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
    expect(items.map((b) => b.textContent)).toEqual([
      "Rename Enter",
      "Change colour…",
      "Move to section…",
      "Hide from sidebar",
    ]);
    expect(items[1]?.disabled).toBe(true);
    expect(items[2]?.disabled).toBe(true);
    expect(items[3]?.classList.contains("danger")).toBe(true);
    expect(menu.querySelector("hr")).not.toBeNull();
    expect(menu.querySelector("kbd")?.textContent).toBe("Enter");
  });

  it("shows Change colour only for Spaces", () => {
    renderSidebar();
    fireEvent.contextMenu(itemEl("dash-sprint"), { clientX: 20, clientY: 20 });
    const menu = screen.getByRole("menu");
    expect(Array.from(menu.querySelectorAll('[role="menuitem"]')).map((b) => b.textContent)).toEqual([
      "Rename Enter",
      "Move to section…",
      "Hide from sidebar",
    ]);
    expect(screen.queryByText("Change colour…")).toBeNull();
  });

  it("closes on Escape", () => {
    renderSidebar();
    fireEvent.contextMenu(itemEl("sp-hal"), { clientX: 100, clientY: 120 });
    expect(screen.getByRole("menu")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("closes on an outside click but not on a click inside the menu", () => {
    renderSidebar();
    fireEvent.contextMenu(itemEl("sp-hal"), { clientX: 100, clientY: 120 });
    const menu = screen.getByRole("menu");
    fireEvent.click(menu.querySelector("hr") as HTMLElement);
    expect(screen.getByRole("menu")).toBeTruthy();
    fireEvent.click(document.body);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("moves focus between enabled items with the arrow keys", () => {
    renderSidebar();
    fireEvent.contextMenu(itemEl("sp-hal"), { clientX: 100, clientY: 120 });
    fireEvent.keyDown(document, { key: "ArrowDown" });
    expect(document.activeElement?.textContent).toContain("Rename");
    fireEvent.keyDown(document, { key: "ArrowDown" });
    expect(document.activeElement?.textContent).toBe("Hide from sidebar");
    fireEvent.keyDown(document, { key: "ArrowDown" });
    expect(document.activeElement?.textContent).toContain("Rename");
    fireEvent.keyDown(document, { key: "ArrowUp" });
    expect(document.activeElement?.textContent).toBe("Hide from sidebar");

    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.contextMenu(itemEl("dash-sprint"), { clientX: 100, clientY: 120 });
    fireEvent.keyDown(document, { key: "ArrowUp" });
    expect(document.activeElement?.textContent).toBe("Hide from sidebar");
  });

  it("dispatches hide and closes the menu", () => {
    const { onAction } = renderSidebar();
    fireEvent.contextMenu(itemEl("dash-sprint"), { clientX: 100, clientY: 120 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Hide from sidebar" }));
    expect(onAction).toHaveBeenCalledWith({ type: "hide", id: "dash-sprint" });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("starts renaming from the menu", () => {
    const { onAction } = renderSidebar();
    fireEvent.contextMenu(itemEl("dash-sprint"), { clientX: 100, clientY: 120 });
    fireEvent.click(screen.getByRole("menuitem", { name: /Rename/ }));
    expect(screen.queryByRole("menu")).toBeNull();
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "Renamed" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onAction).toHaveBeenCalledWith({ type: "rename", id: "dash-sprint", label: "Renamed" });
  });
});

describe("Sidebar hidden items", () => {
  it("toggles hidden items and marks them with reduced-opacity class", () => {
    renderSidebar();
    expect(screen.queryByText("Calder & Pike")).toBeNull();
    const toggle = screen.getByRole("button", { name: "Show 6 hidden" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    const shownBefore = Array.from(
      document.querySelectorAll('.side-sec[data-sec="spaces"] .side-item .label'),
    ).map((node) => node.textContent ?? "");
    fireEvent.click(toggle);
    // Hidden Spaces follow the shown ones, alphabetically.
    const items = Array.from(document.querySelectorAll('.side-sec[data-sec="spaces"] .side-item'));
    const labels = items.map((node) => node.querySelector(".label")?.textContent ?? "");
    expect(labels.slice(0, shownBefore.length)).toEqual(shownBefore);
    const hiddenLabels = labels.slice(shownBefore.length);
    expect(hiddenLabels).toHaveLength(6);
    expect(hiddenLabels).toEqual([...hiddenLabels].sort((a, b) => a.localeCompare(b)));
    expect(items.slice(shownBefore.length).every((node) => node.classList.contains("off"))).toBe(true);
    const hidden = screen.getByText("Calder & Pike").closest(".side-item");
    expect(hidden?.classList.contains("off")).toBe(true);
    expect(screen.getByText("Wexley Media")).toBeTruthy();
    expect(toggle.textContent).toBe("Hide 6 hidden");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    fireEvent.click(toggle);
    expect(screen.queryByText("Calder & Pike")).toBeNull();
  });

  it("offers Show in sidebar for hidden items", () => {
    const { onAction } = renderSidebar();
    fireEvent.click(screen.getByRole("button", { name: "Show 6 hidden" }));
    fireEvent.contextMenu(screen.getByText("Calder & Pike"), { clientX: 100, clientY: 120 });
    expect(screen.queryByRole("menuitem", { name: "Hide from sidebar" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "Show in sidebar" }));
    expect(onAction).toHaveBeenCalledWith({ type: "show", id: "sp-cal" });
  });
});

describe("Sidebar drag and drop", () => {
  function rect(height = 32): DOMRect {
    return {
      top: 0,
      bottom: height,
      left: 0,
      right: 200,
      width: 200,
      height,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect;
  }

  function fireDrag(el: Element, type: string, extra: Record<string, unknown> = {}) {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.assign(event, extra);
    fireEvent(el, event);
  }

  function transfer() {
    return { setData: vi.fn(), effectAllowed: "", dropEffect: "" };
  }

  it("shows drop-before and dispatches move", () => {
    const { onAction } = renderSidebar();
    const dt = transfer();
    const source = itemEl("dash-support");
    const target = itemEl("dash-week");
    const targetLi = target.closest("li") as HTMLLIElement;
    targetLi.getBoundingClientRect = () => rect();

    fireDrag(source, "dragstart", { dataTransfer: dt });
    expect(source.classList.contains("dragging")).toBe(true);
    expect(dt.setData).toHaveBeenCalledWith("text/plain", "dash-support");
    expect(dt.effectAllowed).toBe("move");
    fireDrag(targetLi, "dragover", { clientY: 4, dataTransfer: dt });
    expect(targetLi.classList.contains("drop-before")).toBe(true);
    fireDrag(targetLi, "drop", { clientY: 4, dataTransfer: dt });
    expect(onAction).toHaveBeenCalledWith({ type: "move", id: "dash-support", beforeId: "dash-week" });
    expect(targetLi.classList.contains("drop-before")).toBe(false);
  });

  it("shows drop-after and moves to the end", () => {
    const { onAction } = renderSidebar();
    const source = itemEl("dash-support");
    const target = itemEl("dash-week");
    const targetLi = target.closest("li") as HTMLLIElement;
    targetLi.getBoundingClientRect = () => rect();
    fireDrag(source, "dragstart", { dataTransfer: transfer() });
    fireDrag(targetLi, "dragover", { clientY: 24, dataTransfer: transfer() });
    expect(targetLi.classList.contains("drop-after")).toBe(true);
    fireDrag(targetLi, "drop", { clientY: 24, dataTransfer: transfer() });
    expect(onAction).toHaveBeenCalledWith({ type: "move", id: "dash-support", beforeId: null });
    fireDrag(source, "dragend");
    expect(source.classList.contains("dragging")).toBe(false);
  });

  it("ignores drops into another section", () => {
    const { onAction } = renderSidebar();
    const source = itemEl("dash-support");
    const targetLi = itemEl("sp-hal").closest("li") as HTMLLIElement;
    targetLi.getBoundingClientRect = () => rect();
    fireDrag(source, "dragstart", { dataTransfer: transfer() });
    fireDrag(targetLi, "dragover", { clientY: 24, dataTransfer: transfer() });
    expect(targetLi.className).toBe("");
    fireDrag(targetLi, "drop", { clientY: 24 });
    expect(onAction).not.toHaveBeenCalled();
  });
});

describe("Sidebar dashboards", () => {
  function fireDragLocal(el: Element, type: string, extra: Record<string, unknown> = {}) {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.assign(event, extra);
    fireEvent(el, event);
  }

  function renderWithDashboards() {
    const onDashboardAction = vi.fn();
    const utils = renderSidebar({ onDashboardAction });
    return { ...utils, onDashboardAction };
  }

  it("opens the New dashboard menu with New and Import", () => {
    const { onDashboardAction } = renderWithDashboards();
    fireEvent.click(screen.getByRole("button", { name: "New dashboard" }));
    expect(screen.getByRole("menuitem", { name: "New dashboard" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: /Import dashboard/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitem", { name: "New dashboard" }));
    expect(onDashboardAction).toHaveBeenCalledWith({ type: "new" });
    expect(screen.queryByRole("menu", { name: "Dashboards" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "New dashboard" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Import dashboard/ }));
    expect(onDashboardAction).toHaveBeenCalledWith({ type: "import" });
  });

  it("shows Rename, Duplicate, Export and Delete for a dashboard and dispatches them", () => {
    const { onDashboardAction } = renderWithDashboards();
    fireEvent.contextMenu(itemEl("dash-support"), { clientX: 40, clientY: 40 });
    const menu = screen.getByRole("menu");
    expect(
      Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).map(
        (button) => button.textContent,
      ),
    ).toEqual([
      "Rename Enter",
      "Change icon…",
      "Duplicate",
      "Export",
      "Hide from sidebar",
      "Delete",
    ]);
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Duplicate" }));
    expect(onDashboardAction).toHaveBeenCalledWith({ type: "duplicate", dashboardId: "support" });

    fireEvent.contextMenu(itemEl("dash-sprint"), { clientX: 40, clientY: 40 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Export" }));
    expect(onDashboardAction).toHaveBeenCalledWith({ type: "export", dashboardId: "sprint" });

    fireEvent.contextMenu(itemEl("dash-week"), { clientX: 40, clientY: 40 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    expect(onDashboardAction).toHaveBeenCalledWith({ type: "delete", dashboardId: "week" });

    fireEvent.doubleClick(itemEl("dash-support"));
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "Desk" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onDashboardAction).toHaveBeenCalledWith({ type: "rename", dashboardId: "support", name: "Desk" });
  });

  it("disables Delete when there is only one dashboard", () => {
    const one = defaultSidebar.map((section) =>
      section.id === "dashboards"
        ? { ...section, items: section.items.slice(0, 1) }
        : section,
    );
    renderSidebar({ sections: one, onDashboardAction: vi.fn() });
    fireEvent.contextMenu(itemEl("dash-support"), { clientX: 20, clientY: 20 });
    const remove = screen.getByRole("menuitem", { name: "Delete" }) as HTMLButtonElement;
    expect(remove.disabled).toBe(true);
    expect(remove.getAttribute("title")).toBe("Keep at least one dashboard");
  });

  it("opens the menu from the keyboard and reorders with Alt+Arrow keys", () => {
    const { onDashboardAction } = renderWithDashboards();
    const item = itemEl("dash-support");
    item.focus();
    fireEvent.keyDown(item, { key: "F10", shiftKey: true });
    expect(screen.getByRole("menu")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });

    fireEvent.keyDown(item, { key: "ArrowDown", altKey: true });
    expect(onDashboardAction).toHaveBeenCalledWith({
      type: "move",
      dashboardId: "support",
      beforeId: "week",
    });
    expect(screen.getByText("Moved Support desk to position 2 of 3")).toBeTruthy();

    const first = itemEl("dash-support");
    fireEvent.keyDown(first, { key: "ArrowUp", altKey: true });
    expect(screen.getByText("Support desk is already first")).toBeTruthy();
  });

  it("dispatches dashboard drag reorder through onDashboardAction", () => {
    const { onAction, onDashboardAction } = renderWithDashboards();
    const source = itemEl("dash-support");
    const targetLi = itemEl("dash-week").closest("li") as HTMLLIElement;
    targetLi.getBoundingClientRect = () =>
      ({ top: 0, bottom: 32, left: 0, right: 200, width: 200, height: 32, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    const dt = { setData: vi.fn(), effectAllowed: "", dropEffect: "" };
    fireDragLocal(source, "dragstart", { dataTransfer: dt });
    fireDragLocal(targetLi, "dragover", { clientY: 24, dataTransfer: dt });
    fireDragLocal(targetLi, "drop", { clientY: 24, dataTransfer: dt });
    expect(onDashboardAction).toHaveBeenCalledWith({
      type: "move",
      dashboardId: "support",
      beforeId: null,
    });
    expect(onAction).not.toHaveBeenCalled();
  });
});

describe("Sidebar collapse", () => {
  it("has no toggle of its own (it lives in the header) and shows the collapsed class", () => {
    const { rerender, props } = renderSidebar({ platform: "linux" });
    expect(screen.queryByRole("button", { name: /sidebar \(/ })).toBeNull();
    rerender(<Sidebar {...props} platform="macos" collapsed />);
    expect(document.querySelector(".sidebar")?.classList.contains("collapsed")).toBe(true);
  });

  it("gives collapsed items names as tooltips and accessible labels, and search a label", () => {
    renderSidebar({ collapsed: true, platform: "macos" });
    const dash = itemEl("dash-support");
    expect(dash.getAttribute("title")).toBe("Support desk");
    expect(dash.getAttribute("aria-label")).toBe("Support desk");
    const hal = itemEl("sp-hal");
    expect(hal.getAttribute("title")).toBe("Halden Logistics");
    expect(hal.getAttribute("aria-label")).toBe("Halden Logistics");
    const search = document.querySelector<HTMLButtonElement>(".side-search");
    expect(search?.getAttribute("title")).toBe("Jump to ticket or Space (⌘K)");
    expect(search?.getAttribute("aria-label")).toBe("Jump to ticket or Space (⌘K)");
    const settings = screen.getByRole("button", { name: "Settings" });
    expect(settings.getAttribute("title")).toBe("Settings");
  });

  it("expands before starting a rename from the keyboard or context menu", () => {
    const onToggleCollapsed = vi.fn();
    renderSidebar({ collapsed: true, onToggleCollapsed });
    fireEvent.contextMenu(itemEl("sp-hal"), { clientX: 10, clientY: 10 });
    fireEvent.click(screen.getByRole("menuitem", { name: /Rename/ }));
    expect(onToggleCollapsed).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("textbox")).toBeTruthy();
  });
});

describe("Sidebar space logos", () => {
  const withSpaceKeys = defaultSidebar.map((section) =>
    section.id === "spaces"
      ? {
          ...section,
          items: section.items.map((item, index) => ({
            ...item,
            spaceKey: index === 0 ? "HAL" : index === 1 ? "BRT" : index === 2 ? "OKA" : index === 3 ? "MFC" : undefined,
          })),
        }
      : section,
  );

  it("renders SpaceLogo tiles instead of colour dots when logos are on", () => {
    renderSidebar({ sections: withSpaceKeys, showSpaceLogos: true });
    const hal = itemEl("sp-hal");
    expect(hal.querySelector(".side-logo")).not.toBeNull();
    expect(hal.querySelector(".swatch")).toBeNull();
    expect(hal.querySelector(".side-logo")?.textContent).toBe("H");
    expect(itemEl("sp-brt").querySelector(".side-logo")).not.toBeNull();
  });

  it("renders colour dots when Space logos are off", () => {
    renderSidebar({ sections: withSpaceKeys, showSpaceLogos: false });
    const hal = itemEl("sp-hal");
    expect(hal.querySelector(".side-logo")).toBeNull();
    expect(hal.querySelector(".swatch")).not.toBeNull();
  });
});

describe("Sidebar dashboard icons and hiding", () => {
  it("offers Change icon and opens the icon modal with the current icon focused", () => {
    const onDashboardAction = vi.fn();
    const sections = defaultSidebar.map((section) =>
      section.id === "dashboards"
        ? {
            ...section,
            items: section.items.map((item, index) =>
              index === 0 ? { ...item, dashboardIcon: "rocket" as const } : item,
            ),
          }
        : section,
    );
    renderSidebar({ sections, onDashboardAction });
    fireEvent.contextMenu(itemEl("dash-support"), { clientX: 20, clientY: 20 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Change icon…" }));
    expect(screen.getByRole("dialog", { name: "Change icon" })).toBeTruthy();
    const rocket = screen.getByRole("button", { name: "Rocket" });
    expect(rocket.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Star" }));
    expect(onDashboardAction).toHaveBeenCalledWith({
      type: "icon",
      dashboardId: "support",
      icon: "star",
    });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("hides dashboards through onAction and disables hiding the last shown one", () => {
    const first = renderSidebar();
    fireEvent.contextMenu(itemEl("dash-sprint"), { clientX: 20, clientY: 20 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Hide from sidebar" }));
    expect(first.onAction).toHaveBeenCalledWith({ type: "hide", id: "dash-sprint" });
    first.unmount();

    const singleShown = defaultSidebar.map((section) =>
      section.id === "dashboards"
        ? {
            ...section,
            items: [
              section.items[0] as (typeof section.items)[number],
              ...section.items.slice(1).map((item) => ({ ...item, hidden: true })),
            ],
          }
        : section,
    );
    renderSidebar({ sections: singleShown, onDashboardAction: vi.fn() });
    fireEvent.contextMenu(itemEl("dash-support"), { clientX: 20, clientY: 20 });
    const hide = screen.getByRole("menuitem", { name: "Hide from sidebar" }) as HTMLButtonElement;
    expect(hide.disabled).toBe(true);
    expect(hide.getAttribute("title")).toBe("Keep at least one dashboard shown");
  });
});
