import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Connection, Dashboard, SpaceSummary } from "./bindings";

const mocks = vi.hoisted(() => ({
  appInfo: vi.fn(),
  connection: vi.fn(),
  connectJira: vi.fn(),
  disconnectJira: vi.fn(),
  tempoConnection: vi.fn(),
  tempoWeek: vi.fn(),
  connectTempo: vi.fn(),
  disconnectTempo: vi.fn(),
  tempoDailyTarget: vi.fn(),
  setTempoDailyTarget: vi.fn(),
  syncStatus: vi.fn(),
  syncNow: vi.fn(),
  spaces: vi.fn(),
  dashboards: vi.fn(),
  saveDashboards: vi.fn(),
  uiState: vi.fn(),
  setUiState: vi.fn(),
  listenSync: vi.fn(),
  listenCache: vi.fn(),
  setActivityContext: vi.fn(),
  notificationSettings: vi.fn(),
  saveNotificationSettings: vi.fn(),
  notificationCounts: vi.fn(),
  listNotifications: vi.fn(),
  markNotificationRead: vi.fn(),
  markAllNotificationsRead: vi.fn(),
  notificationPermission: vi.fn(),
  openNotificationSettings: vi.fn(),
  sendTestNotification: vi.fn(),
  listenNotificationClicked: vi.fn(),
  listenNotificationSettings: vi.fn(),
  listenNotificationsChanged: vi.fn(),
  quitApp: vi.fn(),
}));

vi.mock("./bindings", () => ({
  TEMPO_DAILY_TARGET_DEFAULT: 27000,
  commands: {
    appInfo: mocks.appInfo,
    titleBar: () =>
      Promise.resolve({
        status: "ok",
        data: { supported: false, saved: "system", active: "system", insetLeft: 0, insetRight: 0 },
      }),
    connection: mocks.connection,
    connectJira: mocks.connectJira,
    disconnectJira: mocks.disconnectJira,
    tempoConnection: mocks.tempoConnection,
    tempoWeek: mocks.tempoWeek,
    connectTempo: mocks.connectTempo,
    disconnectTempo: mocks.disconnectTempo,
    tempoDailyTarget: mocks.tempoDailyTarget,
    setTempoDailyTarget: mocks.setTempoDailyTarget,
    syncStatus: mocks.syncStatus,
    syncNow: mocks.syncNow,
    spaces: mocks.spaces,
    githubConnection: vi.fn().mockResolvedValue({ status: "ok", data: null }),
    connectGithub: vi.fn(),
    disconnectGithub: vi.fn(),
    calendarConnection: vi.fn().mockResolvedValue({ status: "ok", data: null }),
    connectCalendar: vi.fn(),
    disconnectCalendar: vi.fn(),
    googleConnection: vi.fn().mockResolvedValue({ status: "ok", data: null }),
    googleClientId: vi.fn().mockResolvedValue({ status: "ok", data: null }),
    setGoogleClientId: vi.fn(),
    googleSignIn: vi.fn(),
    cancelGoogleSignIn: vi.fn(),
    disconnectGoogle: vi.fn(),
    dashboards: mocks.dashboards,
    saveDashboards: mocks.saveDashboards,
    uiState: mocks.uiState,
    setUiState: mocks.setUiState,
    setActivityContext: mocks.setActivityContext,
    notificationSettings: mocks.notificationSettings,
    saveNotificationSettings: mocks.saveNotificationSettings,
    notificationCounts: mocks.notificationCounts,
    listNotifications: mocks.listNotifications,
    markNotificationRead: mocks.markNotificationRead,
    markAllNotificationsRead: mocks.markAllNotificationsRead,
    notificationPermission: mocks.notificationPermission,
    openNotificationSettings: mocks.openNotificationSettings,
    sendTestNotification: mocks.sendTestNotification,
    quitApp: mocks.quitApp,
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

vi.mock("./ticket/TicketView", async () => {
  const { useEffect } = await import("react");
  return {
    TicketView: ({
      ticketKey,
      onSummaryChange,
    }: {
      ticketKey: string;
      onSummaryChange?: (summary: string) => void;
    }) => {
      useEffect(() => {
        onSummaryChange?.(`Summary for ${ticketKey}`);
      }, [ticketKey, onSummaryChange]);
      return <div data-testid="ticket-view">{ticketKey}</div>;
    },
  };
});

import { App } from "./App";
import { resetUiStateStoreForTests } from "./data/hooks";

const connection: Connection = {
  site: "https://halden.atlassian.net/",
  email: "sam@halden.example",
  accountId: "acct-sam",
  displayName: "Sam Okafor",
  timeZone: "Europe/London",
};

const dashboards: Dashboard[] = [{ id: "support", name: "Support desk", panels: [] }];

const spaces: SpaceSummary[] = [
  { space: { id: "1", key: "HAL", name: "Halden Logistics" }, colour: "#e4572e", source: "logo", count: 3 },
  { space: { id: "2", key: "BRT", name: "Brightwell Foods" }, colour: "#2e7dbd", source: "logo", count: 7 },
];

let connected = true;

beforeEach(() => {
  vi.resetAllMocks();
  resetUiStateStoreForTests();
  connected = true;
  mocks.appInfo.mockResolvedValue({ status: "ok", data: { version: "0.1.0", platform: "macos" } });
  mocks.connection.mockImplementation(() =>
    Promise.resolve({ status: "ok", data: connected ? connection : null }),
  );
  mocks.dashboards.mockResolvedValue({ status: "ok", data: dashboards });
  mocks.spaces.mockResolvedValue({ status: "ok", data: spaces });
  mocks.syncStatus.mockResolvedValue({
    status: "ok",
    data: { phase: "idle", lastSuccess: 100, error: null },
  });
  mocks.tempoConnection.mockResolvedValue({ status: "ok", data: null });
  mocks.tempoWeek.mockResolvedValue({
    status: "ok",
    data: { days: [], loggedSeconds: 0, targetSeconds: 0 },
  });
  mocks.tempoDailyTarget.mockResolvedValue({ status: "ok", data: 27000 });
  mocks.connectTempo.mockResolvedValue({ status: "ok", data: null });
  mocks.disconnectTempo.mockResolvedValue({ status: "ok", data: null });
  mocks.setTempoDailyTarget.mockResolvedValue({ status: "ok", data: null });
  mocks.uiState.mockResolvedValue({ status: "ok", data: null });
  mocks.setUiState.mockResolvedValue({ status: "ok", data: null });
  mocks.setActivityContext.mockResolvedValue({ status: "ok", data: null });
  mocks.listenSync.mockResolvedValue(() => {});
  mocks.listenCache.mockResolvedValue(() => {});
  mocks.listenNotificationClicked.mockResolvedValue(() => {});
  mocks.listenNotificationSettings.mockResolvedValue(() => {});
  mocks.listenNotificationsChanged.mockResolvedValue(() => {});
  mocks.notificationSettings.mockResolvedValue({
    status: "ok",
    data: {
      version: 1,
      masterEnabled: true,
      dnd: { enabled: false, duration: "oneHour", until: null },
      quietHours: { enabled: false, days: [0, 1, 2, 3, 4], startMinute: 1080, endMinute: 540 },
      matrix: {
        clientReplied: { assigned: true, watching: true, followed: false },
        colleagueReplied: { assigned: true, watching: false, followed: false },
        internalNote: { assigned: false, watching: false, followed: false },
        mentioned: { assigned: true, watching: true, followed: true },
        assignedToMe: { assigned: false, watching: false, followed: false },
        statusChanged: { assigned: false, watching: false, followed: false },
        priorityRaised: { assigned: true, watching: true, followed: false },
        slaDueIn30Min: { assigned: true, watching: true, followed: false },
        newTicket: { assigned: false, watching: false, followed: true },
      },
      rules: [],
    },
  });
  mocks.saveNotificationSettings.mockImplementation((settings: unknown) =>
    Promise.resolve({ status: "ok", data: settings }),
  );
  mocks.notificationCounts.mockResolvedValue({ status: "ok", data: { unread: 0, mutedToday: 0 } });
  mocks.listNotifications.mockResolvedValue({ status: "ok", data: [] });
  mocks.markNotificationRead.mockResolvedValue({ status: "ok", data: null });
  mocks.markAllNotificationsRead.mockResolvedValue({ status: "ok", data: null });
  mocks.notificationPermission.mockResolvedValue({ status: "ok", data: "authorized" });
  mocks.openNotificationSettings.mockResolvedValue({ status: "ok", data: null });
  mocks.sendTestNotification.mockResolvedValue({
    status: "ok",
    data: { sent: true, permission: "authorized", error: null },
  });
  mocks.disconnectJira.mockImplementation(() => {
    connected = false;
    return Promise.resolve({ status: "ok", data: null });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("App", () => {
  it("renders the empty app frame while the first connection call is pending", () => {
    mocks.connection.mockReturnValue(new Promise(() => {}));
    const { container } = render(<App />);
    expect(container.querySelector(".app")).not.toBeNull();
    expect(container.querySelector(".spin")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Connect Jira" })).toBeNull();
    expect(screen.queryByRole("navigation", { name: "Sidebar" })).toBeNull();
  });

  it("shows the connect screen with no connection", async () => {
    mocks.connection.mockResolvedValue({ status: "ok", data: null });
    render(<App />);
    expect(await screen.findByRole("heading", { name: "Connect Jira" })).toBeTruthy();
    expect(screen.queryByRole("navigation", { name: "Sidebar" })).toBeNull();
    expect(mocks.dashboards).not.toHaveBeenCalled();
  });

  it("shows live Dashboards and Spaces in the sidebar when connected", async () => {
    const { container } = render(<App />);
    expect(await screen.findByRole("heading", { level: 1, name: "Support desk" })).toBeTruthy();
    expect(screen.getByRole("navigation", { name: "Sidebar" })).toBeTruthy();
    expect(screen.getByText("Dashboards")).toBeTruthy();
    expect(screen.getByText("Spaces")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Halden Logistics/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Brightwell Foods/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Timesheet/ })).toBeTruthy();
    expect(container.querySelector(".content")).not.toBeNull();
    expect(container.querySelector(".topbar")).toBeNull();
    const header = container.querySelector(".apphead");
    expect(header?.querySelector("h1")?.textContent).toBe("Support desk");
    expect(header?.getAttribute("data-tauri-drag-region")).toBe("deep");
    expect(header?.querySelector(".apphead-cluster")?.getAttribute("data-tauri-drag-region")).toBe("false");
    expect(header?.querySelector(".apphead-cluster [title='Sync now']")).not.toBeNull();
    expect(header?.querySelector(".apphead-cluster [title='Do not disturb']")).not.toBeNull();
    expect(header?.querySelector(".apphead-cluster [title='Notifications']")).not.toBeNull();
    expect(container.querySelector(".traffic")).toBeNull();
    expect(screen.getByTitle("Sync now")).toBeTruthy();
    expect(screen.getByTitle("Do not disturb")).toBeTruthy();
    expect(screen.getByTitle("Notifications")).toBeTruthy();
    expect(container.querySelector(".dot")).toBeNull();
    expect(mocks.connection).toHaveBeenCalled();
  });

  it("selects Settings, shows Accounts and disconnects via Change", async () => {
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Support desk" });
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Settings" })).toBeTruthy();
    expect(document.querySelector(".apphead h1")?.textContent).toBe("Settings");
    expect(screen.getByRole("heading", { name: "Accounts" })).toBeTruthy();
    expect(screen.getByText("halden.atlassian.net")).toBeTruthy();
    expect(screen.getByText("Connected")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    expect(mocks.disconnectJira).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(mocks.disconnectJira).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole("heading", { name: "Connect Jira" })).toBeTruthy();
  });

  it("does not disconnect when the confirmation is cancelled", async () => {
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Support desk" });
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    await screen.findByRole("heading", { name: "Accounts" });
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(mocks.disconnectJira).not.toHaveBeenCalled();
    expect(screen.getByText("Connected")).toBeTruthy();
  });

  it("updates the header title when selecting Timesheet", async () => {
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Support desk" });
    fireEvent.click(screen.getByRole("button", { name: /Timesheet/ }));
    expect(await screen.findByRole("heading", { level: 1, name: "Timesheet" })).toBeTruthy();
    expect(mocks.setUiState).toHaveBeenCalledWith("activeItem", JSON.stringify("timesheet"));
  });

  it("goes Back and Forward from sidebar selections and disables the ends", async () => {
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Support desk" });
    const backButton = () => screen.getByRole("button", { name: /^Back/ }) as HTMLButtonElement;
    const forwardButton = () => screen.getByRole("button", { name: /^Forward/ }) as HTMLButtonElement;

    expect(backButton().disabled).toBe(true);
    expect(forwardButton().disabled).toBe(true);
    expect(backButton().getAttribute("aria-label")).toBe("Back (⌘[)");

    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    await screen.findByRole("heading", { level: 1, name: "Settings" });
    await waitFor(() => expect(backButton().disabled).toBe(false));
    expect(forwardButton().disabled).toBe(true);
    expect(backButton().getAttribute("aria-label")).toBe("Back to Support desk (⌘[)");

    fireEvent.click(backButton());
    await screen.findByRole("heading", { level: 1, name: "Support desk" });
    expect(backButton().disabled).toBe(true);
    await waitFor(() => expect(forwardButton().disabled).toBe(false));
    expect(forwardButton().getAttribute("aria-label")).toBe("Forward to Accounts settings (⌘])");

    fireEvent.click(forwardButton());
    await screen.findByRole("heading", { level: 1, name: "Settings" });
    expect(backButton().disabled).toBe(false);
    expect(forwardButton().disabled).toBe(true);
  });

  it("clears Forward when navigating after going Back", async () => {
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Support desk" });
    const backButton = () => screen.getByRole("button", { name: /^Back/ }) as HTMLButtonElement;
    const forwardButton = () => screen.getByRole("button", { name: /^Forward/ }) as HTMLButtonElement;

    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    await screen.findByRole("heading", { level: 1, name: "Settings" });
    fireEvent.click(screen.getByRole("button", { name: /Timesheet/ }));
    await screen.findByRole("heading", { level: 1, name: "Timesheet" });

    fireEvent.click(backButton());
    await screen.findByRole("heading", { level: 1, name: "Settings" });
    await waitFor(() => expect(forwardButton().disabled).toBe(false));

    fireEvent.click(screen.getByRole("button", { name: "Support desk" }));
    await screen.findByRole("heading", { level: 1, name: "Support desk" });
    expect(forwardButton().disabled).toBe(true);
    expect(backButton().disabled).toBe(false);

    fireEvent.click(backButton());
    await screen.findByRole("heading", { level: 1, name: "Settings" });
  });


  it("lands on the final page after rapid Back navigation without stacked pages", async () => {
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Support desk" });
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    await screen.findByRole("heading", { level: 1, name: "Settings" });
    fireEvent.click(screen.getByRole("button", { name: /Timesheet/ }));
    await screen.findByRole("heading", { level: 1, name: "Timesheet" });

    const back = () =>
      document.querySelector<HTMLButtonElement>('.apphead-nav button[aria-label^="Back"]');
    fireEvent.click(back() as HTMLButtonElement);
    fireEvent.click(back() as HTMLButtonElement);

    expect(await screen.findByRole("heading", { level: 1, name: "Support desk" })).toBeTruthy();
    await waitFor(() => {
      expect(document.querySelectorAll(".page")).toHaveLength(1);
      expect(document.querySelector(".page-out")).toBeNull();
      expect(document.querySelector(".page-in")).toBeNull();
    });
    expect(document.querySelector(".apphead-slot h1")?.textContent).toBe("Support desk");
  });

  it("remembers the Settings section through Back, Forward and tooltips", async () => {
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Support desk" });
    const backButton = () => screen.getByRole("button", { name: /^Back/ }) as HTMLButtonElement;
    const forwardButton = () => screen.getByRole("button", { name: /^Forward/ }) as HTMLButtonElement;
    const activeSection = () =>
      document.querySelector(".set-nav a[aria-current='page']")?.textContent ?? null;

    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    await screen.findByRole("heading", { level: 1, name: "Settings" });
    await waitFor(() => expect(activeSection()).toBe("Accounts"));
    expect(backButton().getAttribute("aria-label")).toBe("Back to Support desk (⌘[)");

    fireEvent.click(screen.getByRole("link", { name: "Sidebar" }));
    await waitFor(() => expect(activeSection()).toBe("Sidebar"));
    expect(backButton().getAttribute("aria-label")).toBe("Back to Accounts settings (⌘[)");
    expect(forwardButton().disabled).toBe(true);

    fireEvent.click(screen.getByRole("link", { name: "Tickets" }));
    await waitFor(() => expect(activeSection()).toBe("Tickets"));
    expect(document.querySelector("#tickets.pane.on")).not.toBeNull();
    expect(backButton().getAttribute("aria-label")).toBe("Back to Sidebar settings (⌘[)");

    fireEvent.click(backButton());
    await waitFor(() => expect(activeSection()).toBe("Sidebar"));
    expect(document.querySelector("#sidebar.pane.on")).not.toBeNull();
    expect(backButton().getAttribute("aria-label")).toBe("Back to Accounts settings (⌘[)");
    expect(forwardButton().getAttribute("aria-label")).toBe("Forward to Tickets settings (⌘])");

    fireEvent.click(backButton());
    await waitFor(() => expect(activeSection()).toBe("Accounts"));
    expect(forwardButton().getAttribute("aria-label")).toBe("Forward to Sidebar settings (⌘])");

    fireEvent.click(forwardButton());
    await waitFor(() => expect(activeSection()).toBe("Sidebar"));
    fireEvent.click(forwardButton());
    await waitFor(() => expect(activeSection()).toBe("Tickets"));
    expect(forwardButton().disabled).toBe(true);
  });

  it("adds no history entry when picking the active Settings section", async () => {
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Support desk" });
    const backButton = () => screen.getByRole("button", { name: /^Back/ }) as HTMLButtonElement;
    const forwardButton = () => screen.getByRole("button", { name: /^Forward/ }) as HTMLButtonElement;
    const activeSection = () =>
      document.querySelector(".set-nav a[aria-current='page']")?.textContent ?? null;

    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    await screen.findByRole("heading", { level: 1, name: "Settings" });
    await waitFor(() => expect(activeSection()).toBe("Accounts"));
    fireEvent.click(screen.getByRole("link", { name: "Accounts" }));
    fireEvent.click(backButton());
    await screen.findByRole("heading", { level: 1, name: "Support desk" });

    fireEvent.click(forwardButton());
    await screen.findByRole("heading", { level: 1, name: "Settings" });
    await waitFor(() => expect(activeSection()).toBe("Accounts"));
    fireEvent.click(screen.getByRole("link", { name: "Sidebar" }));
    await waitFor(() => expect(activeSection()).toBe("Sidebar"));
    fireEvent.click(screen.getByRole("link", { name: "Sidebar" }));
    expect(backButton().getAttribute("aria-label")).toBe("Back to Accounts settings (⌘[)");
    fireEvent.click(backButton());
    await waitFor(() => expect(activeSection()).toBe("Accounts"));
  });

  it("restores a remembered settings:tickets location on startup", async () => {
    mocks.uiState.mockImplementation((key: string) =>
      Promise.resolve({
        status: "ok",
        data: key === "activeItem" ? JSON.stringify("settings:tickets") : null,
      }),
    );
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Settings" });
    await waitFor(() => {
      expect(document.querySelector(".set-nav a[aria-current='page']")?.textContent).toBe(
        "Tickets",
      );
    });
    expect(document.querySelector("#tickets.pane.on")).not.toBeNull();
    expect(document.querySelector("#accounts.pane.on")).toBeNull();
    expect((screen.getByRole("button", { name: /^Back/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("maps a remembered settings:spaces location to Sidebar", async () => {
    mocks.uiState.mockImplementation((key: string) =>
      Promise.resolve({
        status: "ok",
        data: key === "activeItem" ? JSON.stringify("settings:spaces") : null,
      }),
    );
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Settings" });
    await waitFor(() => {
      expect(document.querySelector(".set-nav a[aria-current='page']")?.textContent).toBe(
        "Sidebar",
      );
    });
    expect(document.querySelector("#sidebar.pane.on")).not.toBeNull();
    expect(document.querySelector("#accounts.pane.on")).toBeNull();
  });

  it("falls back to Accounts for an unknown or disabled section and skips it in history", async () => {
    mocks.uiState.mockImplementation((key: string) =>
      Promise.resolve({
        status: "ok",
        data: key === "activeItem" ? JSON.stringify("settings:mystery") : null,
      }),
    );
    const { container } = render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Settings" });
    expect(document.querySelector(".set-nav a[aria-current='page']")?.textContent).toBe("Accounts");
    expect(container.querySelector("#accounts.pane.on")).not.toBeNull();

    fireEvent.click(screen.getByRole("link", { name: "Sidebar" }));
    await waitFor(() => {
      expect(document.querySelector(".set-nav a[aria-current='page']")?.textContent).toBe(
        "Sidebar",
      );
    });
    expect((screen.getByRole("button", { name: /^Back/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("ignores the history shortcut while focus is in an editable field", async () => {
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Support desk" });
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    await screen.findByRole("heading", { level: 1, name: "Settings" });

    const host = document.createElement("div");
    const input = document.createElement("input");
    const textarea = document.createElement("textarea");
    const select = document.createElement("select");
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    host.append(input, textarea, select, editable);
    document.body.appendChild(host);
    try {
      for (const target of [input, textarea, select, editable]) {
        fireEvent.keyDown(target, { key: "[", metaKey: true });
        expect(screen.getByRole("heading", { level: 1, name: "Settings" })).toBeTruthy();
      }
      fireEvent.keyDown(window, { key: "[", metaKey: true });
      await screen.findByRole("heading", { level: 1, name: "Support desk" });
    } finally {
      host.remove();
    }
  });


  it("opens Settings › Notifications and toasts when the test notification is clicked", async () => {
    let listener: ((event: { payload: { ticketKey?: string | null; isTest: boolean } }) => void) | null =
      null;
    mocks.listenNotificationClicked.mockImplementation(
      (cb: (event: { payload: { ticketKey?: string | null; isTest: boolean } }) => void) => {
        listener = cb;
        return Promise.resolve(() => {});
      },
    );
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Support desk" });
    await waitFor(() => expect(listener).not.toBeNull());
    act(() => listener?.({ payload: { ticketKey: null, isTest: true } }));
    await screen.findByRole("heading", { name: "Notifications" });
    expect(document.querySelector(".set-nav a[aria-current='page']")?.textContent).toBe(
      "Notifications",
    );
    await waitFor(() =>
      expect(document.querySelector(".toast")?.textContent).toContain("Test notification clicked"),
    );
  });

  it("shows today's logged total on the sidebar Timesheet item when Tempo is connected", async () => {
    const today = `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, "0")}-${String(new Date().getDate()).padStart(2, "0")}`;
    const days = Array.from({ length: 7 }, (_, index) => ({
      date: index === 0 ? today : `1900-01-0${index + 1}`,
      loggedSeconds: index === 0 ? 20700 : 0,
      targetSeconds: index < 5 ? 27000 : 0,
      entries: [],
    }));
    mocks.tempoConnection.mockResolvedValue({
      status: "ok",
      data: { baseUrl: "https://api.tempo.io/4", lastSynced: 1000, lastError: null },
    });
    mocks.tempoWeek.mockResolvedValue({
      status: "ok",
      data: { days, loggedSeconds: 20700, targetSeconds: 135000 },
    });
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Support desk" });
    const timesheet = screen.getByRole("button", { name: /Timesheet/ });
    await waitFor(() =>
      expect(timesheet.querySelector(".meta")?.textContent).toBe("5h 45m"),
    );
  });
  it("sends ticket activity context and clears it when hidden, navigating away or unmounting", async () => {
    let listener:
      | ((event: { payload: { ticketKey?: string | null; isTest: boolean } }) => void)
      | null = null;
    mocks.listenNotificationClicked.mockImplementation(
      (cb: (event: { payload: { ticketKey?: string | null; isTest: boolean } }) => void) => {
        listener = cb;
        return Promise.resolve(() => {});
      },
    );
    const { unmount } = render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Support desk" });
    await waitFor(() => expect(listener).not.toBeNull());
    act(() => listener?.({ payload: { ticketKey: "HAL-479", isTest: false } }));
    await screen.findByTestId("ticket-view");
    const context = { ticketKey: "HAL-479", summary: "Summary for HAL-479" };
    await waitFor(() => expect(mocks.setActivityContext).toHaveBeenCalledWith(context));

    mocks.setActivityContext.mockClear();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => expect(mocks.setActivityContext).toHaveBeenCalledWith(null));

    mocks.setActivityContext.mockClear();
    visibility.mockReturnValue("visible");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => expect(mocks.setActivityContext).toHaveBeenCalledWith(context));

    mocks.setActivityContext.mockClear();
    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    await waitFor(() => expect(mocks.setActivityContext).toHaveBeenCalledWith(null));

    mocks.setActivityContext.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Support desk" }));
    await screen.findByRole("heading", { level: 1, name: "Support desk" });
    await waitFor(() => expect(mocks.setActivityContext).toHaveBeenCalledWith(null));

    mocks.setActivityContext.mockClear();
    unmount();
    await waitFor(() => expect(mocks.setActivityContext).toHaveBeenCalledWith(null));
  });

  it("quits with ⌘Q from the root even on the ConnectScreen", async () => {
    mocks.connection.mockResolvedValue({ status: "ok", data: null });
    mocks.quitApp.mockResolvedValue({ status: "ok", data: null });
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Connect Jira" });
    fireEvent.keyDown(window, { key: "q", metaKey: true });
    expect(mocks.quitApp).toHaveBeenCalledTimes(1);
  });

  it("prevents file drops from navigating the window and removes the listeners on unmount", async () => {
    const { unmount } = render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Support desk" });
    const fileTransfer = { types: ["Files"], files: [], items: [] } as unknown as DataTransfer;
    const textTransfer = { types: ["text/plain"], files: [], items: [] } as unknown as DataTransfer;
    const fileOver = new Event("dragover", { bubbles: true, cancelable: true });
    Object.defineProperty(fileOver, "dataTransfer", { value: fileTransfer });
    window.dispatchEvent(fileOver);
    expect(fileOver.defaultPrevented).toBe(true);
    const fileDrop = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(fileDrop, "dataTransfer", { value: fileTransfer });
    window.dispatchEvent(fileDrop);
    expect(fileDrop.defaultPrevented).toBe(true);
    const textOver = new Event("dragover", { bubbles: true, cancelable: true });
    Object.defineProperty(textOver, "dataTransfer", { value: textTransfer });
    window.dispatchEvent(textOver);
    expect(textOver.defaultPrevented).toBe(false);
    unmount();
    const afterDrop = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(afterDrop, "dataTransfer", { value: fileTransfer });
    window.dispatchEvent(afterDrop);
    expect(afterDrop.defaultPrevented).toBe(false);
  });

});
