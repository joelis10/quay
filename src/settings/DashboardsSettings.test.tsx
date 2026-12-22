import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { Dashboard } from "../bindings";

const mocks = vi.hoisted(() => ({
  dashboards: vi.fn(),
  saveDashboards: vi.fn(),
  exportDashboard: vi.fn(),
  uiState: vi.fn(),
  setUiState: vi.fn(),
  listenCache: vi.fn(),
  uiStore: new Map<string, unknown>(),
  dbStore: [] as Dashboard[],
}));

vi.mock("../bindings", () => ({
  commands: {
    dashboards: mocks.dashboards,
    saveDashboards: mocks.saveDashboards,
    exportDashboard: mocks.exportDashboard,
    uiState: mocks.uiState,
    setUiState: mocks.setUiState,
  },
  events: {
    cacheChanged: { listen: mocks.listenCache },
  },
}));

import { resetUiStateStoreForTests } from "../data/hooks";
import { ToastHost } from "../shell/Toast";
import { DashboardsSettings } from "./DashboardsSettings";

function dashboard(id: string, name: string, icon = "grid"): Dashboard {
  return { id, name, icon, panels: [] };
}

function renderSettings() {
  return render(
    <ToastHost>
      <DashboardsSettings />
    </ToastHost>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  resetUiStateStoreForTests();
  mocks.uiStore.clear();
  mocks.listenCache.mockResolvedValue(() => {});
  mocks.dbStore = [dashboard("support", "Support desk"), dashboard("sprint", "Sprint board", "rocket")];
  mocks.dashboards.mockImplementation(() =>
    Promise.resolve({ status: "ok", data: JSON.parse(JSON.stringify(mocks.dbStore)) as Dashboard[] }),
  );
  mocks.saveDashboards.mockImplementation((next: Dashboard[]) => {
    mocks.dbStore = JSON.parse(JSON.stringify(next)) as Dashboard[];
    return Promise.resolve({ status: "ok", data: null });
  });
  mocks.exportDashboard.mockResolvedValue({
    status: "ok",
    data: "Support desk.quay-dashboard.json",
  });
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
});

afterEach(() => {
  vi.restoreAllMocks();
});

function row(id: string): HTMLElement {
  const el = document.querySelector<HTMLElement>(`.db-row[data-id="${id}"]`);
  if (!el) throw new Error(`missing row ${id}`);
  return el;
}

describe("DashboardsSettings", () => {
  it("lists every dashboard with its icon, show switch and sidebar actions", async () => {
    renderSettings();
    await screen.findByRole("list", { name: "Dashboards in the sidebar" });
    expect(row("support").querySelector(".db-name")?.textContent).toBe("Support desk");
    expect(within(row("support")).getByRole("checkbox", { name: "Show Support desk in sidebar" })).toBeTruthy();
    expect(within(row("sprint")).getByRole("checkbox", { name: "Show Sprint board in sidebar" })).toBeTruthy();
    expect(within(row("support")).getByRole("button", { name: "Rename Support desk" })).toBeTruthy();
    expect(within(row("support")).getByRole("button", { name: "Change icon for Support desk" })).toBeTruthy();
    expect(within(row("support")).getByRole("button", { name: "Duplicate Support desk" })).toBeTruthy();
    expect(within(row("support")).getByRole("button", { name: "Export Support desk" })).toBeTruthy();
    expect(within(row("support")).getByRole("button", { name: "Delete Support desk" })).toBeTruthy();
    expect(row("sprint").querySelector(".db-icon svg")).not.toBeNull();

    // Both are shown, so neither switch is locked.
    expect(
      (within(row("support")).getByRole("checkbox") as HTMLInputElement).disabled,
    ).toBe(false);
  });

  it("hides and shows dashboards in the shared sidebar overlay and disables hiding the last shown one", async () => {
    renderSettings();
    await screen.findByRole("list", { name: "Dashboards in the sidebar" });
    const supportSwitch = within(row("support")).getByRole("checkbox") as HTMLInputElement;
    fireEvent.click(supportSwitch);
    await waitFor(() => expect(supportSwitch.checked).toBe(false));
    expect(mocks.setUiState).toHaveBeenCalledWith(
      "sidebar",
      JSON.stringify({ order: {}, hidden: ["dash:support"], labels: {} }),
    );
    // Sprint board is now the only shown dashboard, so it cannot be hidden.
    const sprintSwitch = within(row("sprint")).getByRole("checkbox") as HTMLInputElement;
    expect(sprintSwitch.checked).toBe(true);
    expect(sprintSwitch.disabled).toBe(true);
    expect(sprintSwitch.closest("label")?.getAttribute("title")).toBe("Keep at least one dashboard shown");

    fireEvent.click(within(row("support")).getByRole("checkbox"));
    await waitFor(() => expect(supportSwitch.checked).toBe(true));
    expect(sprintSwitch.disabled).toBe(false);
  });

  it("renames in place: Enter saves and Escape cancels", async () => {
    renderSettings();
    await screen.findByRole("list", { name: "Dashboards in the sidebar" });
    fireEvent.click(within(row("sprint")).getByRole("button", { name: "Rename Sprint board" }));
    const input = screen.getByLabelText("Rename dashboard") as HTMLInputElement;
    expect(input.value).toBe("Sprint board");
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: "Wrong" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByLabelText("Rename dashboard")).toBeNull();
    expect(mocks.saveDashboards).not.toHaveBeenCalled();

    fireEvent.click(within(row("sprint")).getByRole("button", { name: "Rename Sprint board" }));
    const again = screen.getByLabelText("Rename dashboard");
    fireEvent.change(again, { target: { value: "  Sprint desk  " } });
    fireEvent.keyDown(again, { key: "Enter" });
    await waitFor(() =>
      expect((mocks.saveDashboards.mock.calls.at(-1)?.[0] as Dashboard[])[1]?.name).toBe("Sprint desk"),
    );
    await waitFor(() => expect(row("sprint").querySelector(".db-name")?.textContent).toBe("Sprint desk"));
  });

  it("changes the icon from the same modal as the sidebar and saves it", async () => {
    renderSettings();
    await screen.findByRole("list", { name: "Dashboards in the sidebar" });
    fireEvent.click(within(row("sprint")).getByRole("button", { name: "Change icon for Sprint board" }));
    const dialog = screen.getByRole("dialog", { name: "Change icon" });
    expect(within(dialog).getByRole("button", { name: "Rocket" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(within(dialog).getByRole("button", { name: "Star" }));
    await waitFor(() =>
      expect((mocks.saveDashboards.mock.calls.at(-1)?.[0] as Dashboard[])[1]?.icon).toBe("star"),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("duplicates with the icon, exports, and deletes with Undo", async () => {
    renderSettings();
    await screen.findByRole("list", { name: "Dashboards in the sidebar" });
    fireEvent.click(within(row("sprint")).getByRole("button", { name: "Duplicate Sprint board" }));
    await waitFor(() => expect(mocks.saveDashboards).toHaveBeenCalledTimes(1));
    const afterDuplicate = mocks.saveDashboards.mock.calls[0]?.[0] as Dashboard[];
    expect(afterDuplicate.map((item) => item.name)).toEqual([
      "Support desk",
      "Sprint board",
      "Sprint board copy",
    ]);
    expect(afterDuplicate[2]?.icon).toBe("rocket");
    await waitFor(() => expect(document.querySelectorAll(".db-row")).toHaveLength(3));

    fireEvent.click(within(row("sprint")).getByRole("button", { name: "Export Sprint board" }));
    await screen.findByText("Exported to Support desk.quay-dashboard.json");

    const copyId = afterDuplicate[2]?.id ?? "";
    fireEvent.click(within(row(copyId)).getByRole("button", { name: "Delete Sprint board copy" }));
    await waitFor(() => expect(document.querySelectorAll(".db-row")).toHaveLength(2));
    const toast = document.querySelector(".toast") as HTMLElement;
    expect(toast.textContent).toContain("Deleted \u201cSprint board copy\u201d");
    fireEvent.click(within(toast).getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(document.querySelectorAll(".db-row")).toHaveLength(3));
    expect(row("sprint").querySelector(".db-name")?.textContent).toBe("Sprint board");
  });

  it("disables deleting the only dashboard with a tooltip", async () => {
    mocks.dbStore = [dashboard("support", "Support desk")];
    renderSettings();
    await screen.findByRole("list", { name: "Dashboards in the sidebar" });
    const remove = within(row("support")).getByRole("button", { name: "Delete Support desk" }) as HTMLButtonElement;
    expect(remove.disabled).toBe(true);
    expect(remove.getAttribute("title")).toBe("Keep at least one dashboard");
    const show = within(row("support")).getByRole("checkbox") as HTMLInputElement;
    expect(show.disabled).toBe(true);
    expect(show.closest("label")?.getAttribute("title")).toBe("Keep at least one dashboard shown");
  });
});
