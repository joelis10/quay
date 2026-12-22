import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { CommandError, Connection, Dashboard, NotificationSettings } from "../bindings";

const mocks = vi.hoisted(() => ({
  appInfo: vi.fn(),
  connection: vi.fn(),
  disconnectJira: vi.fn(),
  tempoConnection: vi.fn(),
  tempoWeek: vi.fn(),
  tempoDailyTarget: vi.fn(),
  syncStatus: vi.fn(),
  syncNow: vi.fn(),
  spaces: vi.fn(),
  dashboards: vi.fn(),
  saveDashboards: vi.fn(),
  exportDashboard: vi.fn(),
  importDashboard: vi.fn(),
  panelRows: vi.fn(),
  panelJql: vi.fn(),
  uiState: vi.fn(),
  setUiState: vi.fn(),
  githubConnection: vi.fn(),
  calendarConnection: vi.fn(),
  googleConnection: vi.fn(),
  googleTaskLists: vi.fn(),
  googleTasks: vi.fn(),
  setTaskCompleted: vi.fn(),
  openExternal: vi.fn(),
  listenSync: vi.fn(),
  listenCache: vi.fn(),
  notificationSettings: vi.fn(),
  saveNotificationSettings: vi.fn(),
  notificationCounts: vi.fn(),
  listNotifications: vi.fn(),
  notificationPermission: vi.fn(),
  listenNotificationClicked: vi.fn(),
  listenNotificationSettings: vi.fn(),
  listenNotificationsChanged: vi.fn(),
}));

vi.mock("../bindings", () => ({
  TEMPO_DAILY_TARGET_DEFAULT: 27000,
  PANEL_ROWS_DEFAULT: 10,
  PANEL_ROWS_MAX: 50,
  PANEL_ROWS_SENSIBLE: 25,
  commands: {
    appInfo: mocks.appInfo,
    titleBar: () =>
      Promise.resolve({
        status: "ok",
        data: { supported: false, saved: "system", active: "system", insetLeft: 0, insetRight: 0 },
      }),
    connection: mocks.connection,
    disconnectJira: mocks.disconnectJira,
    tempoConnection: mocks.tempoConnection,
    tempoWeek: mocks.tempoWeek,
    tempoDailyTarget: mocks.tempoDailyTarget,
    syncStatus: mocks.syncStatus,
    syncNow: mocks.syncNow,
    spaces: mocks.spaces,
    dashboards: mocks.dashboards,
    saveDashboards: mocks.saveDashboards,
    exportDashboard: mocks.exportDashboard,
    importDashboard: mocks.importDashboard,
    panelRows: mocks.panelRows,
    panelJql: mocks.panelJql,
    uiState: mocks.uiState,
    setUiState: mocks.setUiState,
    githubConnection: mocks.githubConnection,
    calendarConnection: mocks.calendarConnection,
    googleConnection: mocks.googleConnection,
    googleTaskLists: mocks.googleTaskLists,
    googleTasks: mocks.googleTasks,
    setTaskCompleted: mocks.setTaskCompleted,
    openExternal: mocks.openExternal,
    notificationSettings: mocks.notificationSettings,
    saveNotificationSettings: mocks.saveNotificationSettings,
    notificationCounts: mocks.notificationCounts,
    listNotifications: mocks.listNotifications,
    notificationPermission: mocks.notificationPermission,
  },
  events: {
    titleBar: { listen: () => Promise.resolve(() => {}) },
    syncStatus: { listen: mocks.listenSync },
    cacheChanged: { listen: mocks.listenCache },
    notificationClicked: { listen: mocks.listenNotificationClicked },
    notificationSettingsChanged: { listen: mocks.listenNotificationSettings },
    notificationsChanged: { listen: mocks.listenNotificationsChanged },
  },
}));

import { App } from "../App";
import { resetUiStateStoreForTests } from "../data/hooks";
import { defaultPanelRows, fixtureNow, starterDashboard } from "../fixtures/panels";

const connection: Connection = {
  site: "https://halden.atlassian.net/",
  email: "sam@halden.example",
  accountId: "acct-sam",
  displayName: "Sam Okafor",
  timeZone: "Europe/London",
};

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function makeDashboard(): Dashboard {
  const starter = clone(starterDashboard);
  const ticket = starter.panels[0];
  const notes = starter.panels[4];
  if (!ticket || !notes) throw new Error("missing fixture panels");
  return { id: "support", name: "Support desk", panels: [ticket, notes] };
}

const off = { assigned: false, watching: false, followed: false };
const defaultNotificationSettings: NotificationSettings = {
  version: 1,
  masterEnabled: true,
  dnd: { enabled: false, duration: "oneHour", until: null },
  quietHours: { enabled: false, days: [0, 1, 2, 3, 4], startMinute: 1080, endMinute: 540 },
  matrix: {
    clientReplied: off,
    colleagueReplied: off,
    internalNote: off,
    mentioned: off,
    assignedToMe: off,
    statusChanged: off,
    priorityRaised: off,
    slaDueIn30Min: off,
    newTicket: off,
  },
  rules: [],
};

let savedDashboards: Dashboard[] = [];
let saveOverride: ((next: Dashboard[]) => Promise<unknown>) | null = null;

function renderApp() {
  return render(<App />);
}

function header(container: HTMLElement): HTMLElement {
  const element = container.querySelector(".apphead");
  if (!(element instanceof HTMLElement)) throw new Error("missing header");
  return element;
}

beforeEach(() => {
  vi.resetAllMocks();
  resetUiStateStoreForTests();
  savedDashboards = [makeDashboard()];
  saveOverride = null;
  mocks.appInfo.mockResolvedValue({ status: "ok", data: { version: "0.1.0", platform: "macos" } });
  mocks.connection.mockResolvedValue({ status: "ok", data: connection });
  mocks.disconnectJira.mockResolvedValue({ status: "ok", data: null });
  mocks.dashboards.mockImplementation(() =>
    Promise.resolve({ status: "ok", data: clone(savedDashboards) }),
  );
  mocks.saveDashboards.mockImplementation((next: Dashboard[]) => {
    if (saveOverride) return saveOverride(next);
    savedDashboards = clone(next);
    return Promise.resolve({ status: "ok", data: null });
  });
  mocks.exportDashboard.mockResolvedValue({
    status: "ok",
    data: "Support desk.quay-dashboard.json",
  });
  mocks.importDashboard.mockResolvedValue({ status: "ok", data: null });
  mocks.spaces.mockResolvedValue({ status: "ok", data: [] });
  mocks.listenNotificationClicked.mockResolvedValue(() => {});
  mocks.listenNotificationSettings.mockResolvedValue(() => {});
  mocks.listenNotificationsChanged.mockResolvedValue(() => {});
  mocks.notificationSettings.mockResolvedValue({ status: "ok", data: defaultNotificationSettings });
  mocks.saveNotificationSettings.mockImplementation((settings: unknown) =>
    Promise.resolve({ status: "ok", data: settings }),
  );
  mocks.notificationCounts.mockResolvedValue({ status: "ok", data: { unread: 0, mutedToday: 0 } });
  mocks.listNotifications.mockResolvedValue({ status: "ok", data: [] });
  mocks.notificationPermission.mockResolvedValue({ status: "ok", data: "authorized" });
  mocks.syncStatus.mockResolvedValue({
    status: "ok",
    data: { phase: "idle", lastSuccess: 100, error: null },
  });
  mocks.syncNow.mockResolvedValue({ status: "ok", data: null });
  mocks.tempoConnection.mockResolvedValue({ status: "ok", data: null });
  mocks.tempoWeek.mockResolvedValue({
    status: "ok",
    data: { days: [], loggedSeconds: 0, targetSeconds: 0 },
  });
  mocks.tempoDailyTarget.mockResolvedValue({ status: "ok", data: 27000 });
  mocks.panelRows.mockResolvedValue({ status: "ok", data: defaultPanelRows });
  mocks.panelJql.mockResolvedValue({ status: "ok", data: "project in (HAL)" });
  mocks.uiState.mockResolvedValue({ status: "ok", data: null });
  mocks.setUiState.mockResolvedValue({ status: "ok", data: null });
  mocks.githubConnection.mockResolvedValue({ status: "ok", data: null });
  mocks.calendarConnection.mockResolvedValue({ status: "ok", data: null });
  mocks.googleConnection.mockResolvedValue({ status: "ok", data: null });
  mocks.googleTaskLists.mockResolvedValue({ status: "ok", data: [] });
  mocks.googleTasks.mockResolvedValue({ status: "ok", data: [] });
  mocks.setTaskCompleted.mockResolvedValue({ status: "ok", data: null });
  mocks.openExternal.mockResolvedValue({ status: "ok", data: null });
  mocks.listenSync.mockResolvedValue(() => {});
  mocks.listenCache.mockResolvedValue(() => {});
  vi.spyOn(Date, "now").mockReturnValue(fixtureNow);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Dashboard edit mode in the shell", () => {
  it("enters edit mode from the header, renames the dashboard and a panel, and Cancel restores it all", async () => {
    const { container } = renderApp();
    await waitFor(() => expect(container.querySelectorAll(".panel")).toHaveLength(2));

    fireEvent.click(within(header(container)).getByRole("button", { name: "Edit" }));
    expect(document.body.classList.contains("editing")).toBe(true);
    const name = screen.getByLabelText("Dashboard name") as HTMLInputElement;
    expect(name.value).toBe("Support desk");
    expect(within(header(container)).queryByRole("button", { name: "Edit" })).toBeNull();
    expect(within(header(container)).getByRole("button", { name: "Cancel" })).toBeTruthy();
    expect(within(header(container)).getByRole("button", { name: "Done" })).toBeTruthy();

    const panels = () => Array.from(container.querySelectorAll<HTMLElement>(".panel"));
    expect(panels()).toHaveLength(2);
    panels().forEach((panel) => expect(panel.querySelector(".panel-edit")).not.toBeNull());
    const ticketPanel = panels()[0] as HTMLElement;
    expect(ticketPanel.querySelector(".chips")).not.toBeNull();
    expect(
      within(ticketPanel).getByRole("button", { name: "Filters" }).getAttribute("aria-expanded"),
    ).toBe("true");

    fireEvent.change(name, { target: { value: "Escalations" } });
    fireEvent.change(within(panels()[0] as HTMLElement).getByLabelText("Panel title"), {
      target: { value: "Renamed panel" },
    });
    fireEvent.click(
      within(panels()[1] as HTMLElement).getByRole("button", { name: /^Remove / }),
    );
    expect(panels()).toHaveLength(1);

    fireEvent.click(within(header(container)).getByRole("button", { name: "Cancel" }));
    expect(mocks.saveDashboards).not.toHaveBeenCalled();
    expect(document.body.classList.contains("editing")).toBe(false);
    expect(screen.getByRole("heading", { level: 1, name: "Support desk" })).toBeTruthy();
    expect(panels()).toHaveLength(2);
    expect(
      Array.from(container.querySelectorAll(".panel .panel-h h2")).map((heading) => heading.textContent),
    ).toEqual(["Client replied", "Notes"]);
    expect(panels().every((panel) => panel.querySelector(".panel-edit") === null)).toBe(true);
    expect(screen.queryByLabelText("Dashboard name")).toBeNull();
  });

  it("cancels on Escape when unchanged and asks before discarding changes", async () => {
    const { container } = renderApp();
    await waitFor(() => expect(container.querySelectorAll(".panel")).toHaveLength(2));

    fireEvent.click(within(header(container)).getByRole("button", { name: "Edit" }));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByRole("heading", { level: 1, name: "Support desk" })).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "Discard changes?" })).toBeNull();

    fireEvent.click(within(header(container)).getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Dashboard name"), { target: { value: "Changed" } });
    fireEvent.keyDown(window, { key: "Escape" });
    const dialog = discardDialog();
    expect(within(dialog).getByRole("heading", { name: "Discard changes?" })).toBeTruthy();
    expect((screen.getByLabelText("Dashboard name") as HTMLInputElement).value).toBe("Changed");

    fireEvent.click(within(dialog).getByRole("button", { name: "Keep editing" }));
    expect(screen.queryByRole("dialog", { name: "Discard changes?" })).toBeNull();
    expect((screen.getByLabelText("Dashboard name") as HTMLInputElement).value).toBe("Changed");

    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.click(within(discardDialog()).getByRole("button", { name: "Discard" }));
    expect(screen.getByRole("heading", { level: 1, name: "Support desk" })).toBeTruthy();
    expect(screen.queryByLabelText("Dashboard name")).toBeNull();
    expect(mocks.saveDashboards).not.toHaveBeenCalled();
  });

  it("saves on Done via saveDashboards, exits edit mode and reloads the dashboard", async () => {
    const { container } = renderApp();
    await waitFor(() => expect(container.querySelectorAll(".panel")).toHaveLength(2));
    fireEvent.click(within(header(container)).getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Dashboard name"), { target: { value: "Escalations" } });
    const first = container.querySelectorAll<HTMLElement>(".panel")[0] as HTMLElement;
    fireEvent.change(within(first).getByLabelText("Panel title"), {
      target: { value: "Triage queue" },
    });
    fireEvent.keyDown(
      within(first).getByRole("button", { name: "Resize width of Triage queue" }),
      { key: "ArrowLeft" },
    );
    fireEvent.click(within(header(container)).getByRole("button", { name: "Done" }));

    await waitFor(() => expect(mocks.saveDashboards).toHaveBeenCalledTimes(1));
    const saved = mocks.saveDashboards.mock.calls[0]?.[0] as Dashboard[];
    expect(saved[0]?.name).toBe("Escalations");
    expect(saved[0]?.panels[0]?.title).toBe("Triage queue");
    expect(saved[0]?.panels[0]?.width).toBe("half");
    await screen.findByRole("heading", { level: 1, name: "Escalations" });
    expect(screen.queryByLabelText("Dashboard name")).toBeNull();
    expect(container.querySelector(".panel-edit")).toBeNull();
    expect(document.body.classList.contains("editing")).toBe(false);
  });

  it("shows a spinner while saving and stays in edit mode with an inline error when saving fails", async () => {
    let resolveSave: (value: { status: "error"; error: CommandError }) => void = () => {};
    saveOverride = () =>
      new Promise((resolve) => {
        resolveSave = resolve;
      });
    const { container } = renderApp();
    await waitFor(() => expect(container.querySelectorAll(".panel")).toHaveLength(2));
    fireEvent.click(within(header(container)).getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Dashboard name"), { target: { value: "Not saved" } });
    const done = within(header(container)).getByRole("button", { name: "Done" }) as HTMLButtonElement;
    fireEvent.click(done);
    await waitFor(() => expect(done.getAttribute("aria-busy")).toBe("true"));
    expect(done.querySelector(".spin")).not.toBeNull();
    expect(done.disabled).toBe(true);
    expect((screen.getByLabelText("Dashboard name") as HTMLInputElement).value).toBe("Not saved");

    await act(async () => {
      resolveSave({ status: "error", error: { kind: "storage", message: "Disk full" } });
      await Promise.resolve();
    });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Disk full");
    expect((screen.getByLabelText("Dashboard name") as HTMLInputElement).value).toBe("Not saved");
    expect(within(header(container)).getByRole("button", { name: "Done" })).toBeTruthy();
    expect(savedDashboards[0]?.name).toBe("Support desk");
  });

  it("keeps the draft when navigating away and resumes edit mode on return", async () => {
    const { container } = renderApp();
    await waitFor(() => expect(container.querySelectorAll(".panel")).toHaveLength(2));
    fireEvent.click(within(header(container)).getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Dashboard name"), { target: { value: "Draft name" } });
    const nav = screen.getByRole("navigation", { name: "Sidebar" });
    fireEvent.click(within(nav).getByRole("button", { name: /Timesheet/ }));
    await screen.findByRole("heading", { level: 1, name: "Timesheet" });
    expect(document.body.classList.contains("editing")).toBe(false);
    fireEvent.click(within(nav).getByRole("button", { name: /Support desk/ }));
    await waitFor(() =>
      expect((screen.getByLabelText("Dashboard name") as HTMLInputElement).value).toBe("Draft name"),
    );
    expect(document.body.classList.contains("editing")).toBe(true);
    expect(mocks.saveDashboards).not.toHaveBeenCalled();
  });

  it("adds a ticket list from the header menu, opening the Edit panel dialog for its filter", async () => {
    const { container } = renderApp();
    await waitFor(() => expect(container.querySelectorAll(".panel")).toHaveLength(2));
    const add = within(header(container)).getByRole("button", { name: "Add panel" });
    fireEvent.click(add);
    expect(screen.getByRole("menuitem", { name: /Calendar/ }).hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByRole("menuitem", { name: /Ticket list/ }));

    const dialog = await screen.findByRole("dialog", { name: "Edit panel" });
    expect(screen.getByLabelText("Dashboard name")).toBeTruthy();
    expect(container.querySelectorAll(".panel")).toHaveLength(3);
    fireEvent.change(within(dialog).getByLabelText("Title"), {
      target: { value: "Urgent list" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save panel" }));
    expect(screen.queryByRole("dialog", { name: "Edit panel" })).toBeNull();
    const titles = Array.from(container.querySelectorAll(".panel .panel-h h2")).map(
      (heading) => heading.textContent,
    );
    expect(titles).toContain("Urgent list");
    expect(mocks.saveDashboards).not.toHaveBeenCalled();
  });
});

function sidebar(container: HTMLElement): HTMLElement {
  const element = container.querySelector(".sidebar");
  if (!(element instanceof HTMLElement)) throw new Error("missing sidebar");
  return element;
}

function dashboardItem(id: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(`.sidebar [data-id="dash:${id}"]`);
  if (!element) throw new Error(`missing dashboard ${id}`);
  return element;
}

describe("Dashboards in the sidebar", () => {
  it("creates a new dashboard from the sidebar, opens it empty in edit mode and focuses the name", async () => {
    const { container } = renderApp();
    await waitFor(() => expect(container.querySelectorAll(".panel")).toHaveLength(2));
    fireEvent.click(within(sidebar(container)).getByRole("button", { name: "New dashboard" }));
    expect(screen.getByRole("menuitem", { name: "New dashboard" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: /Import dashboard/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitem", { name: "New dashboard" }));

    await waitFor(() => expect(mocks.saveDashboards).toHaveBeenCalledTimes(1));
    const saved = mocks.saveDashboards.mock.calls[0]?.[0] as Dashboard[];
    expect(saved).toHaveLength(2);
    const created = saved[1] as Dashboard;
    expect(created.name).toBe("New dashboard");
    expect(created.panels).toEqual([]);
    const name = (await screen.findByLabelText("Dashboard name")) as HTMLInputElement;
    expect(name.value).toBe("New dashboard");
    expect(document.activeElement).toBe(name);
    expect(document.body.classList.contains("editing")).toBe(true);
    expect(container.querySelectorAll(".panel")).toHaveLength(0);
    expect(dashboardItem(created.id)).toBeTruthy();
    expect(within(header(container)).getByRole("button", { name: "Add panel" })).toBeTruthy();
    expect(container.querySelector(".add-tile")).not.toBeNull();
  });

  it("renames, duplicates, exports and deletes from the dashboard menu, with Undo and the last-dashboard guard", async () => {
    savedDashboards = [makeDashboard(), { ...makeDashboard(), id: "other", name: "Other desk", panels: [] }];
    const { container } = renderApp();
    await waitFor(() => expect(container.querySelectorAll(".panel")).toHaveLength(2));

    // Right-click menu and duplicate.
    fireEvent.contextMenu(dashboardItem("support"), { clientX: 40, clientY: 40 });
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
    await waitFor(() => expect(mocks.saveDashboards).toHaveBeenCalledTimes(1));
    const afterDuplicate = mocks.saveDashboards.mock.calls[0]?.[0] as Dashboard[];
    expect(afterDuplicate.map((item) => item.name)).toEqual([
      "Support desk",
      "Support desk copy",
      "Other desk",
    ]);
    const copy = afterDuplicate[1] as Dashboard;
    expect(copy.id).not.toBe("support");
    expect(copy.panels.map((panel) => panel.id)).not.toEqual(
      makeDashboard().panels.map((panel) => panel.id),
    );
    await waitFor(() => expect(dashboardItem(copy.id)).toBeTruthy());

    // Export.
    fireEvent.contextMenu(dashboardItem("support"), { clientX: 40, clientY: 40 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Export" }));
    await waitFor(() => expect(mocks.exportDashboard).toHaveBeenCalledTimes(1));
    expect((mocks.exportDashboard.mock.calls[0]?.[0] as Dashboard).name).toBe("Support desk");
    await screen.findByText("Exported to Support desk.quay-dashboard.json");

    // Inline rename via double-click and Enter.
    fireEvent.doubleClick(dashboardItem("other"));
    const input = screen.getByRole("textbox", { name: "Rename item" });
    fireEvent.change(input, { target: { value: "Renamed desk" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(
        (mocks.saveDashboards.mock.calls.at(-1)?.[0] as Dashboard[]).some(
          (item) => item.name === "Renamed desk",
        ),
      ).toBe(true),
    );
    await waitFor(() => expect(dashboardItem("other").textContent).toContain("Renamed desk"));

    // Delete the active dashboard, then undo.
    fireEvent.contextMenu(dashboardItem("support"), { clientX: 40, clientY: 40 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    await waitFor(() => expect(mocks.saveDashboards.mock.calls.at(-1)?.[0]).toHaveLength(2));
    const afterDelete = mocks.saveDashboards.mock.calls.at(-1)?.[0] as Dashboard[];
    expect(afterDelete.some((item) => item.id === "support")).toBe(false);
    await screen.findByRole("heading", { level: 1, name: "Support desk copy" });
    const toast = document.querySelector(".toast") as HTMLElement;
    expect(toast.textContent).toContain("Deleted “Support desk”");
    fireEvent.click(within(toast).getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(mocks.saveDashboards.mock.calls.at(-1)?.[0]).toHaveLength(3));
    const restored = mocks.saveDashboards.mock.calls.at(-1)?.[0] as Dashboard[];
    expect(restored.map((item) => item.id).slice(0, 2)).toEqual(["support", expect.any(String)]);
    expect(restored.some((item) => item.id === "support")).toBe(true);
  });

  it("refuses to delete the last dashboard", async () => {
    const { container } = renderApp();
    await waitFor(() => expect(container.querySelectorAll(".panel")).toHaveLength(2));
    fireEvent.contextMenu(dashboardItem("support"), { clientX: 40, clientY: 40 });
    const remove = screen.getByRole("menuitem", { name: "Delete" }) as HTMLButtonElement;
    expect(remove.disabled).toBe(true);
    expect(remove.getAttribute("title")).toBe("Keep at least one dashboard");
    fireEvent.click(remove);
    expect(mocks.saveDashboards).not.toHaveBeenCalled();
  });

  it("reorders dashboards with Alt+Arrow keys and persists the order", async () => {
    savedDashboards = [makeDashboard(), { ...makeDashboard(), id: "other", name: "Other desk", panels: [] }];
    const { container } = renderApp();
    await waitFor(() => expect(container.querySelectorAll(".panel")).toHaveLength(2));
    const item = dashboardItem("support");
    item.focus();
    fireEvent.keyDown(item, { key: "ArrowDown", altKey: true });
    await waitFor(() => expect(mocks.saveDashboards).toHaveBeenCalledTimes(1));
    const next = mocks.saveDashboards.mock.calls[0]?.[0] as Dashboard[];
    expect(next.map((dashboard) => dashboard.id)).toEqual(["other", "support"]);
    await waitFor(() => {
      const ids = Array.from(document.querySelectorAll(".sidebar [data-id^='dash:']")).map(
        (element) => element.getAttribute("data-id"),
      );
      expect(ids).toEqual(["dash:other", "dash:support"]);
    });
    expect(document.activeElement).toBe(dashboardItem("support"));
  });

  it("opens the dashboard menu from the keyboard with Shift+F10", async () => {
    const { container } = renderApp();
    await waitFor(() => expect(container.querySelectorAll(".panel")).toHaveLength(2));
    const item = dashboardItem("support");
    item.focus();
    fireEvent.keyDown(item, { key: "F10", shiftKey: true });
    expect(screen.getByRole("menu")).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Duplicate" })).toBeTruthy();
  });

  it("imports a dashboard, suffixes only a clashing name and keeps a non-clashing name", async () => {
    const { container } = renderApp();
    await waitFor(() => expect(container.querySelectorAll(".panel")).toHaveLength(2));
    const imported = makeDashboard();
    mocks.importDashboard.mockResolvedValueOnce({ status: "ok", data: imported });
    fireEvent.click(within(sidebar(container)).getByRole("button", { name: "New dashboard" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Import dashboard/ }));
    await waitFor(() => expect(mocks.importDashboard).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mocks.saveDashboards).toHaveBeenCalledTimes(1));
    const afterFirst = mocks.saveDashboards.mock.calls[0]?.[0] as Dashboard[];
    expect(afterFirst.map((dashboard) => dashboard.name)).toEqual([
      "Support desk",
      "Support desk (imported)",
    ]);
    expect(afterFirst[1]?.id).not.toBe(imported.id);
    expect(afterFirst[1]?.panels.map((panel) => panel.id)).not.toEqual(
      imported.panels.map((panel) => panel.id),
    );
    await screen.findByRole("heading", { level: 1, name: "Support desk (imported)" });

    const fresh = { ...makeDashboard(), id: "fresh", name: "Fresh desk", panels: [] };
    mocks.importDashboard.mockResolvedValueOnce({ status: "ok", data: fresh });
    fireEvent.click(within(sidebar(container)).getByRole("button", { name: "New dashboard" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Import dashboard/ }));
    await waitFor(() => expect(mocks.saveDashboards).toHaveBeenCalledTimes(2));
    const afterSecond = mocks.saveDashboards.mock.calls[1]?.[0] as Dashboard[];
    expect(afterSecond.some((dashboard) => dashboard.name === "Fresh desk")).toBe(true);
  });
});

function discardDialog(): HTMLElement {
  return screen.getByRole("dialog", { name: "Discard changes?" });
}
