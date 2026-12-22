import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Connection, Dashboard, PanelRow, SpaceSummary, Ticket, TempoWeek } from "../bindings";

const mocks = vi.hoisted(() => ({
  appInfo: vi.fn(),
  connection: vi.fn(),
  tempoConnection: vi.fn(),
  tempoWeek: vi.fn(),
  tempoDailyTarget: vi.fn(),
  syncStatus: vi.fn(),
  syncNow: vi.fn(),
  spaces: vi.fn(),
  dashboards: vi.fn(),
  saveDashboards: vi.fn(),
  panelRows: vi.fn(),
  uiState: vi.fn(),
  setUiState: vi.fn(),
  ticket: vi.fn(),
  ticketTempo: vi.fn(),
  ticketFields: vi.fn(),
  refreshTicket: vi.fn(),
  openInJira: vi.fn(),
  openExternal: vi.fn(),
  listenSync: vi.fn(),
  listenCache: vi.fn(),
  quickActions: vi.fn(),
  saveQuickActions: vi.fn(),
  planQuickAction: vi.fn(),
  runQuickAction: vi.fn(),
  undoQuickAction: vi.fn(),
  quickActionPeople: vi.fn(),
  quickActionStatuses: vi.fn(),
  quickActionPriorities: vi.fn(),
  quickActionResolutions: vi.fn(),
  quickActionUserFields: vi.fn(),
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
}));

vi.mock("../bindings", () => ({
  PANEL_ROWS_DEFAULT: 10,
  PANEL_ROWS_MAX: 50,
  PANEL_ROWS_SENSIBLE: 25,
  TEMPO_DAILY_TARGET_DEFAULT: 27000,
  commands: {
    appInfo: mocks.appInfo,
    titleBar: () =>
      Promise.resolve({
        status: "ok",
        data: { supported: false, saved: "system", active: "system", insetLeft: 0, insetRight: 0 },
      }),
    connection: mocks.connection,
    tempoConnection: mocks.tempoConnection,
    tempoWeek: mocks.tempoWeek,
    tempoDailyTarget: mocks.tempoDailyTarget,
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
    panelRows: mocks.panelRows,
    uiState: mocks.uiState,
    setUiState: mocks.setUiState,
    ticket: mocks.ticket,
    ticketTempo: mocks.ticketTempo,
    ticketFields: mocks.ticketFields,
    refreshTicket: mocks.refreshTicket,
    openInJira: mocks.openInJira,
    openExternal: mocks.openExternal,
    quickActions: mocks.quickActions,
    saveQuickActions: mocks.saveQuickActions,
    planQuickAction: mocks.planQuickAction,
    runQuickAction: mocks.runQuickAction,
    undoQuickAction: mocks.undoQuickAction,
    quickActionPeople: mocks.quickActionPeople,
    quickActionStatuses: mocks.quickActionStatuses,
    quickActionPriorities: mocks.quickActionPriorities,
    quickActionResolutions: mocks.quickActionResolutions,
    quickActionUserFields: mocks.quickActionUserFields,
    notificationSettings: mocks.notificationSettings,
    saveNotificationSettings: mocks.saveNotificationSettings,
    notificationCounts: mocks.notificationCounts,
    listNotifications: mocks.listNotifications,
    markNotificationRead: mocks.markNotificationRead,
    markAllNotificationsRead: mocks.markAllNotificationsRead,
    notificationPermission: mocks.notificationPermission,
    openNotificationSettings: mocks.openNotificationSettings,
    sendTestNotification: mocks.sendTestNotification,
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
import { localDate } from "../tempo/format";

const connection: Connection = {
  site: "https://halden.atlassian.net/",
  email: "sam@halden.example",
  accountId: "me",
  displayName: "Sam Okafor",
  timeZone: "Europe/London",
};

const spaces: SpaceSummary[] = [
  { space: { id: "1", key: "HAL", name: "Halden Logistics" }, colour: "#e4572e", source: "logo", count: 3 },
];

const row: PanelRow = {
  id: "REP-100",
  key: "HAL-482",
  summary: "Pallet scanner sync failing at Leeds depot",
  spaceKey: "HAL",
  spaceName: "Halden Logistics",
  colour: "#e4572e",
  status: { id: "1", name: "Open", category: "toDo" },
  assignee: null,
  reporter: {
    accountId: "client-1",
    displayName: "Mark Daley",
    kind: "customer",
  },
  lastReply: null,
  created: Date.now() - 2 * 86_400_000,
  updated: Date.now() - 3_600_000,
  prioritised: false,
};

const dashboard: Dashboard = {
  id: "support",
  name: "Support desk",
  panels: [
    {
      id: "client-replied",
      title: "Client replied",
      accent: "#e4572e",
      width: "twoThirds",
      tall: false,
      kind: {
        type: "tickets",
        compact: false,
        filter: {
          source: { kind: "spaces", value: [] },
          matchMode: "all",
          conditions: [],
          titleRules: [],
          sort: "updated",
        },
      },
    },
    {
      id: "tempo-today",
      title: "Today in Tempo",
      accent: "#1d6b57",
      width: "third",
      tall: false,
      kind: { type: "tempoToday" },
    },
  ],
};

function todayWeek(): TempoWeek {
  const today = localDate();
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  const other = `${yesterday.getFullYear()}-${String(yesterday.getMonth() + 1).padStart(2, "0")}-${String(yesterday.getDate()).padStart(2, "0")}`;
  const days = Array.from({ length: 7 }, (_, index) => ({
    date: index === 3 ? today : index === 2 ? other : `1900-01-0${index + 1}`,
    loggedSeconds: index === 3 ? 1800 : 0,
    targetSeconds: 27000,
    entries:
      index === 3
        ? [
            {
              tempoId: "t1",
              issueId: "issue-hal-479",
              issueKey: "HAL-479",
              issueSummary: "Driver app route cache",
              started: Date.UTC(2026, 11, 18, 8, 30),
              durationSeconds: 1800,
              description: "Driver app route cache",
            },
          ]
        : [],
  }));
  return { days, loggedSeconds: 1800, targetSeconds: 189000 };
}

function makeTicket(key: string): Ticket {
  const now = Date.now();
  return {
    issue: {
      id: `issue-${key.toLowerCase()}`,
      key,
      spaceKey: "HAL",
      summary: `Ticket ${key}`,
      status: { id: "1", name: "Open", category: "toDo" },
      priority: { id: "p1", name: "Medium" },
      assignee: null,
      reporter: { accountId: "client-1", displayName: "Mark Daley", kind: "customer" },
      requestType: "Something's broken",
      labels: [],
      resolution: null,
      components: [],
      fixVersions: [],
      dueDate: null,
      requestParticipants: [],
      approvers: [],
      organizations: [],
      descriptionAdf: JSON.stringify({
        type: "doc",
        version: 1,
        content: [{ type: "paragraph", content: [{ type: "text", text: `Body for ${key}` }] }],
      }),
      created: now - 86_400_000,
      updated: now - 3_600_000,
    },
    space: spaces[0] ?? null,
    comments: [],
    changelog: [],
    attachments: [],
    isRequest: true,
    fetchedAt: now,
    customFields: [],
    url: `https://halden.atlassian.net/browse/${key}`,
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  resetUiStateStoreForTests();
  mocks.appInfo.mockResolvedValue({ status: "ok", data: { version: "0.1.0", platform: "macos" } });
  mocks.connection.mockResolvedValue({ status: "ok", data: connection });
  mocks.tempoConnection.mockResolvedValue({
    status: "ok",
    data: { baseUrl: "https://api.tempo.io/4", lastSynced: 1000, lastError: null },
  });
  mocks.tempoWeek.mockResolvedValue({ status: "ok", data: todayWeek() });
  mocks.tempoDailyTarget.mockResolvedValue({ status: "ok", data: 27000 });
  mocks.syncStatus.mockResolvedValue({
    status: "ok",
    data: { phase: "idle", lastSuccess: 100, error: null },
  });
  mocks.syncNow.mockResolvedValue({ status: "ok", data: null });
  mocks.spaces.mockResolvedValue({ status: "ok", data: spaces });
  mocks.dashboards.mockResolvedValue({ status: "ok", data: [dashboard] });
  mocks.quickActions.mockResolvedValue({ status: "ok", data: { version: 2, presets: [] } });
  mocks.saveDashboards.mockResolvedValue({ status: "ok", data: null });
  mocks.panelRows.mockResolvedValue({
    status: "ok",
    data: { rows: [row], total: 1, syncedAt: Date.now() },
  });
  mocks.uiState.mockResolvedValue({ status: "ok", data: null });
  mocks.setUiState.mockResolvedValue({ status: "ok", data: null });
  mocks.ticket.mockImplementation((key: string) =>
    Promise.resolve({ status: "ok", data: makeTicket(key) }),
  );
  mocks.ticketTempo.mockResolvedValue({
    status: "ok",
    data: { connected: false, totalSeconds: 0, entries: [] },
  });
  mocks.ticketFields.mockResolvedValue({ status: "ok", data: { fields: [] } });
  mocks.refreshTicket.mockImplementation((key: string) =>
    Promise.resolve({ status: "ok", data: makeTicket(key) }),
  );
  mocks.openInJira.mockResolvedValue({ status: "ok", data: null });
  mocks.openExternal.mockResolvedValue({ status: "ok", data: null });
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
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function dashboardReady(container: HTMLElement) {
  await screen.findByRole("heading", { level: 1, name: "Support desk" });
  await waitFor(() => {
    expect(container.querySelector('.row[data-key="HAL-482"]')).not.toBeNull();
  });
}

describe("ticket navigation", () => {
  it("opens a ticket from a dashboard row click and goes Back to the dashboard", async () => {
    const { container } = render(<App />);
    await dashboardReady(container);
    const ticketRow = container.querySelector<HTMLElement>('.row[data-key="HAL-482"]');
    fireEvent.click(ticketRow as HTMLElement);
    await waitFor(() => {
      expect(container.querySelector(".apphead .tk-head .key")?.textContent).toBe("HAL-482");
    });
    expect(screen.getByRole("heading", { level: 1, name: "Ticket HAL-482" })).toBeTruthy();
    expect(container.querySelector(".tk-content .tk-head")).toBeNull();
    expect(container.querySelector<HTMLElement>(".apphead")?.classList.contains("tinted")).toBe(true);
    expect(mocks.setUiState).toHaveBeenCalledWith("activeItem", JSON.stringify("ticket:HAL-482"));
    expect(mocks.ticket).toHaveBeenCalledWith("HAL-482");

    const backButton = screen.getByRole("button", { name: /^Back/ });
    expect(backButton.getAttribute("aria-label")).toBe("Back to Support desk (⌘[)");
    expect((backButton as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(backButton);
    await screen.findByRole("heading", { level: 1, name: "Support desk" });
    expect(mocks.setUiState).toHaveBeenCalledWith("activeItem", JSON.stringify("dash:support"));
    expect(screen.getByRole("button", { name: /^Forward/ }).getAttribute("aria-label")).toBe(
      "Forward to HAL-482 (⌘])",
    );
  });


  it("keeps Settings sections and tickets apart in Back and Forward history", async () => {
    const { container } = render(<App />);
    await dashboardReady(container);
    const activeSection = () =>
      document.querySelector(".set-nav a[aria-current='page']")?.textContent ?? null;
    const backButton = () => screen.getByRole("button", { name: /^Back/ }) as HTMLButtonElement;
    const forwardButton = () => screen.getByRole("button", { name: /^Forward/ }) as HTMLButtonElement;

    fireEvent.click(container.querySelector('.row[data-key="HAL-482"]') as HTMLElement);
    await waitFor(() => {
      expect(container.querySelector(".apphead .tk-head .key")?.textContent).toBe("HAL-482");
    });
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    await screen.findByRole("heading", { level: 1, name: "Settings" });
    await waitFor(() => expect(activeSection()).toBe("Accounts"));
    fireEvent.click(screen.getByRole("link", { name: "Sidebar" }));
    await waitFor(() => expect(activeSection()).toBe("Sidebar"));

    fireEvent.click(backButton());
    await waitFor(() => expect(activeSection()).toBe("Accounts"));
    expect(backButton().getAttribute("aria-label")).toBe("Back to HAL-482 (⌘[)");
    fireEvent.click(backButton());
    await waitFor(() => {
      expect(container.querySelector(".apphead .tk-head .key")?.textContent).toBe("HAL-482");
    });
    expect(forwardButton().getAttribute("aria-label")).toBe("Forward to Accounts settings (⌘])");
    fireEvent.click(forwardButton());
    await waitFor(() => expect(activeSection()).toBe("Accounts"));
    expect(forwardButton().getAttribute("aria-label")).toBe("Forward to Sidebar settings (⌘])");
    fireEvent.click(forwardButton());
    await waitFor(() => expect(activeSection()).toBe("Sidebar"));
  });

  it("opens Settings Accounts from the ticket Connect Tempo action and goes Back to the ticket", async () => {
    const { container } = render(<App />);
    await dashboardReady(container);
    fireEvent.click(container.querySelector('.row[data-key="HAL-482"]') as HTMLElement);
    await waitFor(() => {
      expect(container.querySelector(".apphead .tk-head .key")?.textContent).toBe("HAL-482");
    });
    fireEvent.click(await screen.findByRole("button", { name: "Connect Tempo" }));
    await screen.findByRole("heading", { level: 1, name: "Settings" });
    await waitFor(() => {
      expect(document.querySelector(".set-nav a[aria-current='page']")?.textContent).toBe(
        "Accounts",
      );
    });
    expect(container.querySelector("#accounts.pane.on")).not.toBeNull();
    expect(mocks.setUiState).toHaveBeenCalledWith(
      "activeItem",
      JSON.stringify("settings:accounts"),
    );
    const back = screen.getByRole("button", { name: /^Back/ }) as HTMLButtonElement;
    expect(back.getAttribute("aria-label")).toBe("Back to HAL-482 (⌘[)");
    fireEvent.click(back);
    await waitFor(() => {
      expect(container.querySelector(".apphead .tk-head .key")?.textContent).toBe("HAL-482");
    });
  });

  it("opens a ticket when Enter is pressed on a focused row", async () => {
    const { container } = render(<App />);
    await dashboardReady(container);
    const ticketRow = container.querySelector<HTMLElement>('.row[data-key="HAL-482"]');
    fireEvent.keyDown(ticketRow as HTMLElement, { key: "Enter" });
    await waitFor(() => {
      expect(container.querySelector(".apphead .tk-head .key")?.textContent).toBe("HAL-482");
    });
  });

  it("goes Back and Forward with Cmd+[ and Cmd+] on macOS, and mouse buttons 3 and 4", async () => {
    const { container } = render(<App />);
    await dashboardReady(container);

    fireEvent.click(container.querySelector('.row[data-key="HAL-482"]') as HTMLElement);
    await waitFor(() => {
      expect(container.querySelector(".apphead .tk-head .key")?.textContent).toBe("HAL-482");
    });
    fireEvent.keyDown(window, { key: "[", metaKey: true });
    await screen.findByRole("heading", { level: 1, name: "Support desk" });

    fireEvent.keyDown(window, { key: "]", metaKey: true });
    await waitFor(() => {
      expect(container.querySelector(".apphead .tk-head .key")?.textContent).toBe("HAL-482");
    });

    fireEvent.mouseUp(window, { button: 3 });
    await screen.findByRole("heading", { level: 1, name: "Support desk" });
    fireEvent.mouseUp(window, { button: 4 });
    await waitFor(() => {
      expect(container.querySelector(".apphead .tk-head .key")?.textContent).toBe("HAL-482");
    });
  });

  it("uses Ctrl+[ and Ctrl+] on Linux", async () => {
    mocks.appInfo.mockResolvedValue({ status: "ok", data: { version: "0.1.0", platform: "linux" } });
    const { container } = render(<App />);
    await dashboardReady(container);
    await waitFor(() => {
      expect(container.querySelector(".app")?.classList.contains("platform-linux")).toBe(true);
    });

    fireEvent.click(container.querySelector('.row[data-key="HAL-482"]') as HTMLElement);
    await waitFor(() => {
      expect(container.querySelector(".apphead .tk-head .key")?.textContent).toBe("HAL-482");
    });
    fireEvent.keyDown(window, { key: "[", metaKey: true });
    expect(container.querySelector(".apphead .tk-head .key")?.textContent).toBe("HAL-482");
    expect(screen.getByRole("button", { name: /^Back/ }).getAttribute("aria-label")).toBe(
      "Back to Support desk (Ctrl+[)",
    );
    fireEvent.keyDown(window, { key: "[", ctrlKey: true });
    await screen.findByRole("heading", { level: 1, name: "Support desk" });
    fireEvent.keyDown(window, { key: "]", ctrlKey: true });
    await waitFor(() => {
      expect(container.querySelector(".apphead .tk-head .key")?.textContent).toBe("HAL-482");
    });
  });

  it("opens a ticket by clicking its key in Today in Tempo", async () => {
    const { container } = render(<App />);
    await dashboardReady(container);
    const keyButton = await screen.findByRole("button", { name: "HAL-479" });
    fireEvent.click(keyButton);
    await waitFor(() => {
      expect(container.querySelector(".apphead .tk-head .key")?.textContent).toBe("HAL-479");
    });
    expect(screen.getByRole("heading", { level: 1, name: "Ticket HAL-479" })).toBeTruthy();
    expect(mocks.ticket).toHaveBeenCalledWith("HAL-479");
  });
});
