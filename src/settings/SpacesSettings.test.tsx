import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { SpaceSummary } from "../bindings";
import { emptyOverlay, type SidebarOverlay } from "../shell/liveSidebar";

const mocks = vi.hoisted(() => ({
  spaces: vi.fn(),
  uiState: vi.fn(),
  setUiState: vi.fn(),
  listenCache: vi.fn(),
  uiStore: new Map<string, unknown>(),
}));

vi.mock("../bindings", () => ({
  commands: {
    spaces: mocks.spaces,
    uiState: mocks.uiState,
    setUiState: mocks.setUiState,
  },
  events: {
    cacheChanged: { listen: mocks.listenCache },
  },
}));

import { resetUiStateStoreForTests, useUiState } from "../data/hooks";
import { SpacesSettings } from "./SpacesSettings";

function summary(key: string, name: string, colour: string, count: number | null = 0): SpaceSummary {
  return { space: { id: key, key, name }, colour, source: "logo", count };
}

const spaces: SpaceSummary[] = [
  summary("OKA", "Okapi Studio", "#5f8a2a", null),
  summary("HAL", "Halden Logistics", "#e4572e", 3),
  summary("BRT", "Brightwell Foods", "#2e7dbd", 7),
  summary("INT", "Internal", "#6b7480", 0),
  summary("INA", "(Inactive) Alder Archive", "#9a6a00"),
  summary("INB", "(Inactive) Bramble Archive", "#4a525b"),
  summary("INC", "(Inactive) Cedar Archive", "#7a3f8f"),
];

const alphaOrder = [
  "space:INA",
  "space:INB",
  "space:INC",
  "space:BRT",
  "space:HAL",
  "space:INT",
  "space:OKA",
];

function storedOverlay(): SidebarOverlay {
  return mocks.uiStore.get("sidebar") as SidebarOverlay;
}

beforeEach(() => {
  vi.clearAllMocks();
  resetUiStateStoreForTests();
  mocks.uiStore.clear();
  mocks.listenCache.mockResolvedValue(() => {});
  mocks.uiState.mockImplementation((key: string) =>
    Promise.resolve({
      status: "ok",
      data: mocks.uiStore.has(key) ? JSON.stringify(mocks.uiStore.get(key)) : null,
    }),
  );
  mocks.setUiState.mockImplementation((key: string, value: string) => {
    mocks.uiStore.set(key, JSON.parse(value) as unknown);
    return Promise.resolve({ status: "ok", data: null });
  });
  mocks.spaces.mockResolvedValue({ status: "ok", data: spaces });
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function renderLoaded() {
  const utils = render(<SpacesSettings />);
  await screen.findByRole("list", { name: "Spaces in the sidebar" });
  return utils;
}

function rowIds(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll<HTMLElement>(".sp-row")).map(
    (row) => row.dataset.id ?? "",
  );
}

function row(id: string): HTMLElement {
  const el = document.querySelector<HTMLElement>(`.sp-row[data-id="${id}"]`);
  if (!el) throw new Error(`missing row ${id}`);
  return el;
}

function filterInput(): HTMLInputElement {
  return screen.getByLabelText("Filter Spaces") as HTMLInputElement;
}

function rect(height = 44): DOMRect {
  return {
    top: 0,
    bottom: height,
    left: 0,
    right: 600,
    width: 600,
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

describe("SpacesSettings", () => {
  it("lists every Space in sidebar order with swatch, key and shown state", async () => {
    const { container } = await renderLoaded();
    expect(screen.getByRole("heading", { name: "Spaces" })).toBeTruthy();
    expect(rowIds(container)).toEqual(alphaOrder);
    expect(screen.getByText("7 of 7 shown")).toBeTruthy();

    const hal = row("space:HAL");
    expect(within(hal).getByText("Halden Logistics")).toBeTruthy();
    expect(hal.querySelector(".swatch")?.getAttribute("style")).toContain("--c");
    expect((hal.querySelector(".swatch") as HTMLElement).style.getPropertyValue("--c")).toBe("#e4572e");
    const key = hal.querySelector(".sp-key");
    expect(key?.textContent).toBe("HAL");
    expect(key?.classList.contains("mono")).toBe(true);
    expect((within(hal).getByRole("checkbox") as HTMLInputElement).checked).toBe(true);
    expect(hal.querySelector(".ico")).not.toBeNull();
    expect(hal.getAttribute("draggable")).toBe("true");
  });

  it("uses stored order, custom labels and hidden state, showing the original name muted", async () => {
    mocks.uiStore.set("sidebar", {
      order: { spaces: ["space:OKA", "space:HAL"] },
      hidden: ["space:HAL"],
      labels: { "space:OKA": "Okapi team" },
    });
    const { container } = await renderLoaded();
    expect(rowIds(container).slice(0, 2)).toEqual(["space:OKA", "space:HAL"]);
    expect(rowIds(container)).toEqual([
      "space:OKA",
      "space:HAL",
      ...alphaOrder.filter((id) => id !== "space:OKA" && id !== "space:HAL"),
    ]);

    const oka = row("space:OKA");
    expect(within(oka).getByText("Okapi team")).toBeTruthy();
    const original = oka.querySelector(".sp-orig");
    expect(original?.textContent).toBe("Okapi Studio");
    expect(original?.classList.contains("muted")).toBe(true);
    expect((within(oka).getByRole("checkbox") as HTMLInputElement).checked).toBe(true);

    const hal = row("space:HAL");
    expect((within(hal).getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
    expect(hal.querySelector(".sp-orig")).toBeNull();
    expect(screen.getByText("6 of 7 shown")).toBeTruthy();
  });

  it("filters and deselects only the matching Spaces, preserving unrelated overlay data", async () => {
    mocks.uiStore.set("sidebar", {
      order: { dashboards: ["dash:support"], spaces: [] },
      hidden: ["dash:support", "space:GONE"],
      labels: { "space:HAL": "Halden group" },
    });
    const { container } = await renderLoaded();
    fireEvent.change(filterInput(), { target: { value: "inactive" } });

    expect(rowIds(container)).toEqual(["space:INA", "space:INB", "space:INC"]);
    const deselect = screen.getByRole("button", { name: "Deselect 3" });
    expect(screen.getByRole("button", { name: "Select 3" })).toBeTruthy();
    expect(
      screen.getByText(
        "Reordering is off while the filter is active. Clear the filter to change the order.",
      ),
    ).toBeTruthy();
    fireEvent.click(deselect);

    const overlay = storedOverlay();
    expect(overlay.hidden).toEqual([
      "dash:support",
      "space:GONE",
      "space:INA",
      "space:INB",
      "space:INC",
    ]);
    expect(overlay.order).toEqual({ dashboards: ["dash:support"], spaces: [] });
    expect(overlay.labels).toEqual({ "space:HAL": "Halden group" });
    expect(screen.getByText("4 of 7 shown")).toBeTruthy();
    expect(
      (within(row("space:INA")).getByRole("checkbox") as HTMLInputElement).checked,
    ).toBe(false);

    fireEvent.change(filterInput(), { target: { value: "" } });
    expect(rowIds(container)).toEqual(alphaOrder);
    expect(
      (within(row("space:INA")).getByRole("checkbox") as HTMLInputElement).checked,
    ).toBe(false);
    expect(
      (within(row("space:BRT")).getByRole("checkbox") as HTMLInputElement).checked,
    ).toBe(true);

    fireEvent.change(filterInput(), { target: { value: "Inactive" } });
    fireEvent.click(screen.getByRole("button", { name: "Select 3" }));
    expect(storedOverlay().hidden).toEqual(["dash:support", "space:GONE"]);
    expect(storedOverlay().labels).toEqual({ "space:HAL": "Halden group" });
    expect(screen.getByText("7 of 7 shown")).toBeTruthy();

    fireEvent.change(filterInput(), { target: { value: "nothing matches" } });
    expect(screen.getByText("No Spaces match this filter.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Select 0" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(
      (screen.getByRole("button", { name: "Deselect 0" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("toggles a Space by clicking its row label and updates other subscribers live", async () => {
    function SidebarProbe() {
      const [overlay] = useUiState<SidebarOverlay>("sidebar", emptyOverlay);
      return <output data-testid="probe">{JSON.stringify(overlay.hidden)}</output>;
    }
    render(
      <>
        <SpacesSettings />
        <SidebarProbe />
      </>,
    );
    await screen.findByRole("list", { name: "Spaces in the sidebar" });

    const hal = row("space:HAL");
    const checkbox = within(hal).getByRole("checkbox") as HTMLInputElement;
    const label = hal.querySelector(".sp-label") as HTMLElement;
    fireEvent.click(label);
    expect(checkbox.checked).toBe(false);
    expect(storedOverlay().hidden).toEqual(["space:HAL"]);
    expect(screen.getByTestId("probe").textContent).toBe(JSON.stringify(["space:HAL"]));
    expect(screen.getByText("6 of 7 shown")).toBeTruthy();

    fireEvent.click(label);
    expect(checkbox.checked).toBe(true);
    expect(storedOverlay().hidden).toEqual([]);
    expect(screen.getByTestId("probe").textContent).toBe(JSON.stringify([]));
    expect(screen.getByText("7 of 7 shown")).toBeTruthy();
  });

  it("selects and deselects all Space rows when no filter is active", async () => {
    const { container } = await renderLoaded();
    fireEvent.click(screen.getByRole("button", { name: "Deselect all" }));
    expect(storedOverlay().hidden).toEqual(alphaOrder);
    expect(
      Array.from(container.querySelectorAll<HTMLInputElement>(".sp-check")).every(
        (input) => !input.checked,
      ),
    ).toBe(true);
    expect(screen.getByText("0 of 7 shown")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Select all" }));
    expect(storedOverlay().hidden).toEqual([]);
    expect(screen.getByText("7 of 7 shown")).toBeTruthy();
  });

  it("reorders by drag and drop while keeping other overlay fields", async () => {
    mocks.uiStore.set("sidebar", {
      order: { dashboards: ["dash:support"] },
      hidden: ["dash:support", "space:GONE"],
      labels: { "space:HAL": "Halden group" },
    });
    const { container } = await renderLoaded();
    const before = rowIds(container);
    const sourceId = before[0] ?? "";
    const targetId = before[2] ?? "";
    const source = row(sourceId);
    const target = row(targetId);
    target.getBoundingClientRect = () => rect();
    const dt = transfer();

    fireDrag(source, "dragstart", { dataTransfer: dt });
    expect(source.classList.contains("dragging")).toBe(true);
    expect(dt.setData).toHaveBeenCalledWith("text/plain", sourceId);
    expect(dt.effectAllowed).toBe("move");
    fireDrag(target, "dragover", { clientY: 40, dataTransfer: dt });
    expect(target.classList.contains("drop-after")).toBe(true);
    fireDrag(target, "drop", { clientY: 40, dataTransfer: dt });

    const expected = before.filter((id) => id !== sourceId);
    const targetIndex = expected.indexOf(targetId);
    expected.splice(targetIndex + 1, 0, sourceId);
    expect(rowIds(container)).toEqual(expected);
    const overlay = storedOverlay();
    expect(overlay.order.spaces).toEqual(expected);
    expect(overlay.order.dashboards).toEqual(["dash:support"]);
    expect(overlay.hidden).toEqual(["dash:support", "space:GONE"]);
    expect(overlay.labels).toEqual({ "space:HAL": "Halden group" });
  });

  it("reorders with Alt+Up/Down on a focused row and announces the move", async () => {
    const { container } = await renderLoaded();
    const before = rowIds(container);
    const movingId = before[1] ?? "";
    const moving = row(movingId);
    moving.focus();
    fireEvent.keyDown(moving, { key: "ArrowDown", altKey: true });

    const expected = [...before];
    const moved = expected.splice(1, 1)[0];
    if (!moved) throw new Error("missing row");
    expected.splice(2, 0, moved);
    expect(rowIds(container)).toEqual(expected);
    expect(storedOverlay().order.spaces).toEqual(expected);
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toBe("Moved (Inactive) Bramble Archive to position 3 of 7"),
    );
    await waitFor(() => expect(document.activeElement).toBe(row(movingId)));

    const current = row(movingId);
    fireEvent.keyDown(current, { key: "ArrowUp", altKey: true });
    expect(rowIds(container)).toEqual(before);

    const first = row(before[0] ?? "");
    first.focus();
    const calls = mocks.setUiState.mock.calls.length;
    fireEvent.keyDown(first, { key: "ArrowUp", altKey: true });
    expect(mocks.setUiState).toHaveBeenCalledTimes(calls);
    expect(rowIds(container)).toEqual(before);
    expect(screen.getByRole("status").textContent).toBe(
      "(Inactive) Alder Archive is already first",
    );
  });

  it("disables reordering while a filter is active", async () => {
    const { container } = await renderLoaded();
    fireEvent.change(filterInput(), { target: { value: "Halden" } });
    const hal = row("space:HAL");
    expect(hal.getAttribute("draggable")).toBe("false");
    expect(hal.classList.contains("reorder-off")).toBe(true);
    hal.focus();
    fireEvent.keyDown(hal, { key: "ArrowDown", altKey: true });
    expect(mocks.setUiState).not.toHaveBeenCalled();
    expect(rowIds(container)).toEqual(["space:HAL"]);

    fireEvent.change(filterInput(), { target: { value: "" } });
    expect(row("space:HAL").getAttribute("draggable")).toBe("true");
    expect(
      screen.getByText("Drag a row to reorder, or focus a row and press Alt+Up or Alt+Down."),
    ).toBeTruthy();
  });

  it("keeps the page shape and shows a small spinner while Spaces load", () => {
    mocks.spaces.mockReturnValue(new Promise(() => {}));
    mocks.uiState.mockReturnValue(new Promise(() => {}));
    const { container } = render(<SpacesSettings />);
    expect(screen.getByRole("heading", { name: "Spaces" })).toBeTruthy();
    expect(container.querySelector(".sp-box")).not.toBeNull();
    expect((filterInput() as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Select all" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(container.querySelector(".sp-loading .spin")).not.toBeNull();
    expect(screen.getByText("Loading Spaces")).toBeTruthy();
    expect(container.querySelectorAll(".sp-row")).toHaveLength(0);
  });
});

describe("SpacesSettings Space logos", () => {
  it("shows Space logos on by default and stores the switch", async () => {
    await renderLoaded();
    const toggle = screen.getByRole("checkbox", { name: "Space logos" }) as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    fireEvent.click(toggle);
    expect(toggle.checked).toBe(false);
    expect(mocks.uiStore.get("sidebarSpaceLogos")).toBe(false);
    expect(mocks.setUiState).toHaveBeenCalledWith("sidebarSpaceLogos", "false");
  });

  it("reflects a stored off value", async () => {
    mocks.uiStore.set("sidebarSpaceLogos", false);
    await renderLoaded();
    expect((screen.getByRole("checkbox", { name: "Space logos" }) as HTMLInputElement).checked).toBe(false);
  });
});
