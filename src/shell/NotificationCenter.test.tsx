import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type {
  NotificationCounts,
  NotificationRecord,
  NotificationSettings,
  SpaceSummary,
} from "../bindings";
import { defaultNotificationSettings } from "../notifications/model";

const mocks = vi.hoisted(() => ({
  notificationSettings: vi.fn(),
  saveNotificationSettings: vi.fn(),
  notificationCounts: vi.fn(),
  listNotifications: vi.fn(),
  markNotificationRead: vi.fn(),
  markAllNotificationsRead: vi.fn(),
  listenSettings: vi.fn(),
  listenCounts: vi.fn(),
  listenClicked: vi.fn(),
}));

vi.mock("../bindings", () => ({
  commands: {
    notificationSettings: mocks.notificationSettings,
    saveNotificationSettings: mocks.saveNotificationSettings,
    notificationCounts: mocks.notificationCounts,
    listNotifications: mocks.listNotifications,
    markNotificationRead: mocks.markNotificationRead,
    markAllNotificationsRead: mocks.markAllNotificationsRead,
    notificationPermission: vi.fn().mockResolvedValue({ status: "ok", data: "authorized" }),
    openNotificationSettings: vi.fn(),
    sendTestNotification: vi.fn(),
  },
  events: {
    notificationSettingsChanged: { listen: mocks.listenSettings },
    notificationsChanged: { listen: mocks.listenCounts },
    notificationClicked: { listen: mocks.listenClicked },
  },
}));

import { NotificationTools } from "./NotificationCenter";

const spaces: SpaceSummary[] = [
  { space: { id: "1", key: "HAL", name: "Halden Logistics" }, colour: "#e4572e", source: "logo", count: 3 },
  { space: { id: "2", key: "BRT", name: "Brightwell Foods" }, colour: "#2e7dbd", source: "logo", count: 2 },
];

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function record(overrides: Partial<NotificationRecord> = {}): NotificationRecord {
  return {
    id: 1,
    event: "clientReplied",
    ticketKey: "HAL-482",
    ticketSummary: "URGENT: Pallet scanner sync failing at Leeds depot",
    spaceKey: "HAL",
    actorAccountId: "client-1",
    actorName: "Mark Ellis",
    actorAvatarUrl: null,
    text: "replied",
    body: "Still broken",
    created: Date.now() - 6 * 60_000,
    read: false,
    delivered: true,
    sound: false,
    mutedReason: null,
    ...overrides,
  };
}

let settings: NotificationSettings;
let counts: NotificationCounts;
let records: NotificationRecord[];
let countsListener: ((event: { payload: NotificationCounts }) => void) | null;

beforeEach(() => {
  vi.clearAllMocks();
  settings = clone(defaultNotificationSettings());
  counts = { unread: 2, mutedToday: 14 };
  records = [
    record({ id: 1, read: false }),
    record({
      id: 2,
      event: "colleagueReplied",
      ticketKey: "BRT-1043",
      ticketSummary: "Recipe import drops allergen fields on save",
      spaceKey: "BRT",
      actorName: "Priya Nandakumar",
      text: "replied",
      created: Date.now() - 19 * 60_000,
      read: true,
    }),
  ];
  countsListener = null;
  mocks.notificationSettings.mockImplementation(() =>
    Promise.resolve({ status: "ok", data: clone(settings) }),
  );
  mocks.saveNotificationSettings.mockImplementation((next: NotificationSettings) => {
    settings = clone(next);
    return Promise.resolve({ status: "ok", data: clone(settings) });
  });
  mocks.notificationCounts.mockImplementation(() =>
    Promise.resolve({ status: "ok", data: { ...counts } }),
  );
  mocks.listNotifications.mockImplementation(() =>
    Promise.resolve({ status: "ok", data: clone(records) }),
  );
  mocks.markNotificationRead.mockImplementation((id: number) => {
    const found = records.find((item) => item.id === id);
    if (found) found.read = true;
    counts = { ...counts, unread: Math.max(0, counts.unread - 1) };
    return Promise.resolve({ status: "ok", data: null });
  });
  mocks.markAllNotificationsRead.mockImplementation(() => {
    records = records.map((item) => ({ ...item, read: true }));
    counts = { ...counts, unread: 0 };
    return Promise.resolve({ status: "ok", data: null });
  });
  mocks.listenSettings.mockResolvedValue(() => {});
  mocks.listenCounts.mockImplementation(
    (cb: (event: { payload: NotificationCounts }) => void) => {
      countsListener = cb;
      return Promise.resolve(() => {});
    },
  );
  mocks.listenClicked.mockResolvedValue(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function openPopover(expectedBadge = "2") {
  const onOpenSettings = vi.fn();
  const onOpenTicket = vi.fn();
  const result = render(
    <NotificationTools
      spaces={spaces}
      onOpenSettings={onOpenSettings}
      onOpenTicket={onOpenTicket}
    />,
  );
  await waitFor(() => expect(screen.getByTitle("Notifications").textContent).toBe(expectedBadge));
  fireEvent.click(screen.getByTitle("Notifications"));
  const dialog = await screen.findByRole("dialog", { name: "Notifications" });
  const items = await within(dialog).findAllByRole("button", {
    name: /Mark Ellis|Priya Nandakumar|Quay/,
  });
  expect(items.length).toBeGreaterThan(0);
  return { ...result, onOpenSettings, onOpenTicket, dialog };
}

describe("Notification bell popover", () => {
  it("shows recent notifications with actor, ticket key colour and time ago", async () => {
    const { dialog } = await openPopover();
    expect(within(dialog).getByText("Mark Ellis")).toBeTruthy();
    expect(within(dialog).getByText("6 min ago")).toBeTruthy();
    const key = within(dialog).getByText("HAL-482");
    expect(key.style.getPropertyValue("--c")).toBe("#e4572e");
    expect(within(dialog).getByText("Priya Nandakumar")).toBeTruthy();
    expect(within(dialog).getByText("BRT-1043").style.getPropertyValue("--c")).toBe("#2e7dbd");
    expect(within(dialog).getByText("14 muted today")).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Mark all read" })).toBeTruthy();
  });

  it("marks a notification read and opens its ticket when clicked", async () => {
    const { onOpenTicket, dialog } = await openPopover();
    const item = within(dialog).getByRole("button", { name: /Mark Ellis/ });
    fireEvent.click(item);
    await waitFor(() => expect(mocks.markNotificationRead).toHaveBeenCalledWith(1));
    expect(onOpenTicket).toHaveBeenCalledWith("HAL-482");
    expect(screen.queryByRole("dialog", { name: "Notifications" })).toBeNull();
  });

  it("does not mark an already read notification again", async () => {
    const { onOpenTicket, dialog } = await openPopover();
    fireEvent.click(within(dialog).getByRole("button", { name: /Priya Nandakumar/ }));
    expect(mocks.markNotificationRead).not.toHaveBeenCalled();
    expect(onOpenTicket).toHaveBeenCalledWith("BRT-1043");
  });

  it("marks all read and clears the badge", async () => {
    const { dialog } = await openPopover();
    fireEvent.click(within(dialog).getByRole("button", { name: "Mark all read" }));
    await waitFor(() => expect(mocks.markAllNotificationsRead).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTitle("Notifications").querySelector(".dot")).toBeNull());
    await waitFor(() =>
      expect(within(dialog).queryByRole("button", { name: "Mark all read" })).toBeNull(),
    );
  });

  it("opens Settings › Notifications from Rules", async () => {
    const { onOpenSettings, dialog } = await openPopover();
    fireEvent.click(within(dialog).getByRole("button", { name: "Rules" }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog", { name: "Notifications" })).toBeNull();
  });

  it("shows an empty state and keeps the muted total", async () => {
    records = [];
    counts = { unread: 0, mutedToday: 14 };
    const result = render(
      <NotificationTools spaces={spaces} onOpenSettings={() => {}} onOpenTicket={() => {}} />,
    );
    fireEvent.click(screen.getByTitle("Notifications"));
    const dialog = await screen.findByRole("dialog", { name: "Notifications" });
    expect(await within(dialog).findByText("You're all caught up.")).toBeTruthy();
    expect(within(dialog).getByText("14 muted today")).toBeTruthy();
    result.unmount();
  });

  it("shows coalesced summary notifications without opening a ticket", async () => {
    records = [
      record({
        id: 9,
        event: "summary",
        ticketKey: "",
        ticketSummary: "6 new notifications",
        spaceKey: "",
        actorName: "Quay",
        text: "posted 6 new notifications",
        body: "6 new notifications on HAL-1, HAL-2 and 4 more",
      }),
    ];
    counts = { unread: 1, mutedToday: 0 };
    const { onOpenTicket, dialog } = await openPopover("1");
    expect(within(dialog).getByText(/6 new notifications on HAL-1/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: /Quay/ }));
    await waitFor(() => expect(mocks.markNotificationRead).toHaveBeenCalledWith(9));
    expect(onOpenTicket).not.toHaveBeenCalled();
  });

  it("updates the badge live from the notifications-changed event", async () => {
    const result = render(
      <NotificationTools spaces={spaces} onOpenSettings={() => {}} onOpenTicket={() => {}} />,
    );
    await waitFor(() => expect(screen.getByTitle("Notifications").textContent).toBe("2"));
    act(() => countsListener?.({ payload: { unread: 5, mutedToday: 3 } }));
    expect(screen.getByTitle("Notifications").textContent).toBe("5");
    result.unmount();
  });
});

describe("Header Do not disturb", () => {
  it("toggles DND on with the saved duration and off again", async () => {
    render(
      <NotificationTools spaces={spaces} onOpenSettings={() => {}} onOpenTicket={() => {}} />,
    );
    const button = await waitFor(() => {
      const found = screen.getByTitle("Do not disturb");
      expect(found.textContent).toBe("");
      return found;
    });
    expect(button.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(button);
    await waitFor(() => expect(settings.dnd.enabled).toBe(true));
    expect(settings.dnd.until).not.toBeNull();
    await waitFor(() =>
      expect(screen.getByTitle("Do not disturb").getAttribute("aria-pressed")).toBe("true"),
    );
    expect(screen.getByTitle("Do not disturb").textContent).toBe("Do not disturb");
    fireEvent.click(screen.getByTitle("Do not disturb"));
    await waitFor(() => {
      expect(settings.dnd.enabled).toBe(false);
      expect(settings.dnd.until).toBeNull();
    });
    await waitFor(() =>
      expect(screen.getByTitle("Do not disturb").getAttribute("aria-pressed")).toBe("false"),
    );
  });

  it("reflects DND changed from Settings", async () => {
    settings = {
      ...settings,
      dnd: { enabled: true, duration: "untilTurnedOff", until: null },
    };
    render(
      <NotificationTools spaces={spaces} onOpenSettings={() => {}} onOpenTicket={() => {}} />,
    );
    await waitFor(() =>
      expect(screen.getByTitle("Do not disturb").getAttribute("aria-pressed")).toBe("true"),
    );
  });
});
