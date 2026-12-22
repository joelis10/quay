import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type {
  NotificationPermission,
  NotificationSettings,
  TestNotificationResult,
} from "../bindings";
import { defaultNotificationSettings } from "../notifications/model";
import { resetUiStateStoreForTests } from "../data/hooks";

const mocks = vi.hoisted(() => ({
  appInfo: vi.fn(),
  spaces: vi.fn(),
  notificationSettings: vi.fn(),
  saveNotificationSettings: vi.fn(),
  notificationCounts: vi.fn(),
  listNotifications: vi.fn(),
  notificationPermission: vi.fn(),
  openNotificationSettings: vi.fn(),
  sendTestNotification: vi.fn(),
  listenSettings: vi.fn(),
  listenCounts: vi.fn(),
  listenClicked: vi.fn(),
}));

vi.mock("../bindings", () => ({
  commands: {
    appInfo: mocks.appInfo,
    spaces: mocks.spaces,
    notificationSettings: mocks.notificationSettings,
    saveNotificationSettings: mocks.saveNotificationSettings,
    notificationCounts: mocks.notificationCounts,
    listNotifications: mocks.listNotifications,
    notificationPermission: mocks.notificationPermission,
    openNotificationSettings: mocks.openNotificationSettings,
    sendTestNotification: mocks.sendTestNotification,
    uiState: vi.fn().mockResolvedValue({ status: "ok", data: null }),
    setUiState: vi.fn().mockResolvedValue({ status: "ok", data: null }),
  },
  events: {
    cacheChanged: { listen: vi.fn().mockResolvedValue(() => {}) },
    notificationSettingsChanged: { listen: mocks.listenSettings },
    notificationsChanged: { listen: mocks.listenCounts },
    notificationClicked: { listen: mocks.listenClicked },
  },
}));

import { NotificationsSettings } from "./NotificationsSettings";

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

let stored: NotificationSettings;

beforeEach(() => {
  vi.clearAllMocks();
  resetUiStateStoreForTests();
  stored = clone(defaultNotificationSettings());
  mocks.appInfo.mockResolvedValue({ status: "ok", data: { version: "0.1.0", platform: "macos" } });
  mocks.spaces.mockResolvedValue({
    status: "ok",
    data: [
      {
        space: { id: "1", key: "HAL", name: "Halden Logistics" },
        colour: "#e4572e",
        source: "logo",
        count: 3,
      },
      {
        space: { id: "2", key: "BRT", name: "Brightwell Foods" },
        colour: "#2e7dbd",
        source: "logo",
        count: 2,
      },
    ],
  });
  mocks.notificationSettings.mockImplementation(() =>
    Promise.resolve({ status: "ok", data: clone(stored) }),
  );
  mocks.saveNotificationSettings.mockImplementation((settings: NotificationSettings) => {
    stored = clone(settings);
    return Promise.resolve({ status: "ok", data: clone(stored) });
  });
  mocks.notificationCounts.mockResolvedValue({
    status: "ok",
    data: { unread: 0, mutedToday: 14 },
  });
  mocks.listNotifications.mockResolvedValue({ status: "ok", data: [] });
  mocks.notificationPermission.mockResolvedValue({ status: "ok", data: "authorized" });
  mocks.openNotificationSettings.mockResolvedValue({ status: "ok", data: null });
  mocks.sendTestNotification.mockResolvedValue({
    status: "ok",
    data: { sent: true, permission: "authorized", error: null },
  });
  mocks.listenSettings.mockResolvedValue(() => {});
  mocks.listenCounts.mockResolvedValue(() => {});
  mocks.listenClicked.mockResolvedValue(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function renderPane() {
  const result = render(<NotificationsSettings />);
  await screen.findByRole("checkbox", { name: "Notifications" });
  return result;
}

function ruleRows(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(".rule"));
}

function fireDrag(el: Element, type: string, extra: Record<string, unknown> = {}) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(event, extra);
  fireEvent(el, event);
}

describe("Settings › Notifications controls", () => {
  it("toggles the master switch, DND and quiet hours", async () => {
    const { container } = await renderPane();
    const master = screen.getByRole("checkbox", { name: "Notifications" }) as HTMLInputElement;
    expect(master.checked).toBe(true);
    fireEvent.click(master);
    await waitFor(() => expect(stored.masterEnabled).toBe(false));

    // DND select and switch store an expiry based on the chosen duration.
    fireEvent.change(screen.getByLabelText("Do not disturb duration"), {
      target: { value: "untilTurnedOff" },
    });
    await waitFor(() => expect(stored.dnd.duration).toBe("untilTurnedOff"));
    const dnd = screen.getByRole("checkbox", { name: "Do not disturb" }) as HTMLInputElement;
    fireEvent.click(dnd);
    await waitFor(() => {
      expect(stored.dnd.enabled).toBe(true);
      expect(stored.dnd.until).toBeNull();
    });
    fireEvent.change(screen.getByLabelText("Do not disturb duration"), {
      target: { value: "oneHour" },
    });
    await waitFor(() => {
      expect(stored.dnd.duration).toBe("oneHour");
      expect(stored.dnd.until).toBeGreaterThan(Date.now());
    });

    const quiet = screen.getByRole("checkbox", { name: "Quiet hours" }) as HTMLInputElement;
    fireEvent.click(quiet);
    await waitFor(() => expect(stored.quietHours.enabled).toBe(true));

    // Edit quiet hours: days and times, saved from the dialog.
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const dialog = await screen.findByRole("dialog", { name: "Quiet hours" });
    expect(within(dialog).getByRole("button", { name: "Saturday" }).getAttribute("aria-pressed")).toBe(
      "false",
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Saturday" }));
    fireEvent.change(within(dialog).getByLabelText("From"), { target: { value: "19:30" } });
    fireEvent.change(within(dialog).getByLabelText("To"), { target: { value: "07:15" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save quiet hours" }));
    await waitFor(() => {
      expect(stored.quietHours.days).toContain(5);
      expect(stored.quietHours.startMinute).toBe(19 * 60 + 30);
      expect(stored.quietHours.endMinute).toBe(7 * 60 + 15);
    });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Quiet hours" })).toBeNull());
    expect(container.textContent).toContain("19:30 to 07:15");
  });

  it("shows the event matrix with dashes for N/A cells and disabled SLA controls", async () => {
    await renderPane();
    const matrix = document.querySelector(".notif-matrix");
    expect(matrix).not.toBeNull();
    expect(document.querySelectorAll(".notif-matrix .na")).toHaveLength(4);

    const clientFollowed = screen.getByRole("checkbox", {
      name: "Client replied for Followed Spaces",
    }) as HTMLInputElement;
    expect(clientFollowed.checked).toBe(false);
    fireEvent.click(clientFollowed);
    await waitFor(() =>
      expect(stored.matrix.clientReplied.followed).toBe(true),
    );

    const sla = screen.getByRole("checkbox", {
      name: /SLA due in 30 min for Assigned to me/,
    }) as HTMLInputElement;
    expect(sla.disabled).toBe(true);
    expect(sla.title).toBe("SLA data isn't synced yet");
    expect(document.querySelector(".notif-matrix-note")?.textContent).toContain(
      "SLA data isn't synced yet",
    );
    const rows = Array.from(document.querySelectorAll(".notif-matrix tbody th")).map(
      (cell) => cell.textContent,
    );
    expect(rows).toEqual([
      "Client replied",
      "Colleague replied",
      "Internal note",
      "Mentioned",
      "Assigned to me",
      "Status changed",
      "Priority raised",
      "SLA due in 30 min",
      "New ticket",
    ]);
  });

  it("shows the muted today count from notification counts", async () => {
    await renderPane();
    expect(screen.getByText("14 muted today")).toBeTruthy();
  });
});

describe("Settings › Notifications test notification", () => {
  it("shows a spinner in place of the icon while sending, then an inline sent note", async () => {
    let resolve: (value: { status: "ok"; data: TestNotificationResult }) => void = () => {};
    mocks.sendTestNotification.mockReturnValue(
      new Promise((done) => {
        resolve = done;
      }),
    );
    await renderPane();
    const button = screen.getByRole("button", { name: /Send test notification/ }) as HTMLButtonElement;
    expect(button.querySelector("svg.ico")).not.toBeNull();
    fireEvent.click(button);
    await waitFor(() => expect(mocks.sendTestNotification).toHaveBeenCalledWith(true));
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect(button.querySelector(".spin")).not.toBeNull();
    expect(button.querySelector("svg.ico")).toBeNull();
    expect(screen.getByText("Send test notification")).toBeTruthy();

    resolve({
      status: "ok",
      data: { sent: true, permission: "authorized", error: null },
    });
    expect(
      await screen.findByText(
        "Sent. No banner? A Focus or screen sharing can hold it back; it will be in Notification Centre.",
      ),
    ).toBeTruthy();
    expect(button.getAttribute("aria-busy")).toBeNull();
    expect(button.querySelector("svg.ico")).not.toBeNull();
  });

  it("sends the sound variant only when With sound is ticked", async () => {
    await renderPane();
    const sound = screen.getByLabelText("With sound") as HTMLInputElement;
    expect(sound.checked).toBe(true);
    fireEvent.click(sound);
    fireEvent.click(screen.getByRole("button", { name: /Send test notification/ }));
    await waitFor(() => expect(mocks.sendTestNotification).toHaveBeenCalledWith(false));
  });

  it("shows the denied state inline and opens System Settings", async () => {
    mocks.notificationPermission.mockResolvedValue({
      status: "ok",
      data: "denied" satisfies NotificationPermission,
    });
    mocks.sendTestNotification.mockResolvedValue({
      status: "ok",
      data: { sent: false, permission: "denied", error: null },
    });
    await renderPane();
    expect(
      await screen.findByText("Notifications are turned off for Quay in System Settings"),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open Notification Settings" }));
    await waitFor(() => expect(mocks.openNotificationSettings).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: /Send test notification/ }));
    await waitFor(() => expect(mocks.sendTestNotification).toHaveBeenCalled());
    expect(screen.queryByText(/^Sent\./)).toBeNull();
  });

  it("says macOS will ask, without a System Settings button, before permission is decided", async () => {
    mocks.notificationPermission.mockResolvedValue({ status: "ok", data: "notDetermined" });
    await renderPane();
    expect(await screen.findByText(/asks whether Quay may show notifications/)).toBeTruthy();
    expect(screen.queryByText("Notifications are turned off for Quay in System Settings")).toBeNull();
    expect(screen.queryByRole("button", { name: "Open Notification Settings" })).toBeNull();
  });

  it("does not offer System Settings when the platform is unsupported", async () => {
    mocks.notificationPermission.mockResolvedValue({ status: "ok", data: "unsupported" });
    await renderPane();
    expect(
      await screen.findByText(
        /^Desktop notifications aren't available on this system yet\.$|^macOS only shows notifications from the Quay app/,
      ),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Open Notification Settings" })).toBeNull();
  });

  it("uses desktop wording without macOS terms on Linux", async () => {
    mocks.appInfo.mockResolvedValue({ status: "ok", data: { version: "0.1.0", platform: "linux" } });
    mocks.notificationPermission.mockResolvedValue({ status: "ok", data: "denied" });
    mocks.sendTestNotification.mockResolvedValue({
      status: "ok",
      data: { sent: false, permission: "denied", error: null },
    });
    await renderPane();
    expect(
      await screen.findByText("Notifications are turned off for Quay in your notification settings"),
    ).toBeTruthy();
    expect(screen.queryByText(/System Settings/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open Notification Settings" }));
    await waitFor(() => expect(mocks.openNotificationSettings).toHaveBeenCalledTimes(1));
  });

  it("shows the Linux sent note after a test notification", async () => {
    mocks.appInfo.mockResolvedValue({ status: "ok", data: { version: "0.1.0", platform: "linux" } });
    await renderPane();
    fireEvent.click(screen.getByRole("button", { name: /Send test notification/ }));
    expect(
      await screen.findByText(
        "Sent. If nothing appeared, check your desktop's notification settings for Quay.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/Notification Centre/)).toBeNull();
  });
});

describe("Settings › Notifications rules", () => {
  it("adds a rule with several conditions and sound breakthrough", async () => {
    const { container } = await renderPane();
    const before = ruleRows(container).length;
    fireEvent.click(screen.getByRole("button", { name: "Add rule" }));
    const dialog = await screen.findByRole("dialog", { name: "Add rule" });
    fireEvent.change(within(dialog).getByLabelText("Title contains any"), {
      target: { value: "URGENT, P1, outage" },
    });
    fireEvent.change(within(dialog).getByLabelText("Client is"), {
      target: { value: "Halden Logistics" },
    });
    fireEvent.change(within(dialog).getByLabelText("Priority is"), {
      target: { value: "Highest" },
    });
    fireEvent.change(within(dialog).getByLabelText("Reporter's email domain"), {
      target: { value: "@marlowfinch.example" },
    });
    fireEvent.change(within(dialog).getByLabelText("Action"), {
      target: { value: "notifyWithSound" },
    });
    fireEvent.click(within(dialog).getByLabelText("Ignores Do not disturb"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save rule" }));
    await waitFor(() => expect(stored.rules?.length).toBe(before + 1));
    const saved = stored.rules?.[stored.rules.length - 1];
    expect(saved?.conditions).toEqual({
      titleContains: ["URGENT", "P1", "outage"],
      client: "Halden Logistics",
      reporterDomain: "marlowfinch.example",
      priority: "Highest",
    });
    expect(saved?.action).toBe("notifyWithSound");
    expect(saved?.ignoreDnd).toBe(true);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Add rule" })).toBeNull());
    expect(ruleRows(container).length).toBe(before + 1);
  });

  it("refuses a rule with no conditions", async () => {
    await renderPane();
    fireEvent.click(screen.getByRole("button", { name: "Add rule" }));
    const dialog = await screen.findByRole("dialog", { name: "Add rule" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save rule" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe("Add at least one condition");
    expect(mocks.saveNotificationSettings).not.toHaveBeenCalled();
  });

  it("edits, toggles and deletes rules", async () => {
    const { container } = await renderPane();
    const first = ruleRows(container)[0] as HTMLElement;
    expect(first.textContent).toContain("Title contains");
    expect(first.textContent).toContain("Notify with sound");
    expect(first.textContent).toContain("Ignores Do not disturb");
    fireEvent.click(within(first).getByRole("button", { name: "Edit rule" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit rule" });
    const words = within(dialog).getByLabelText("Title contains any") as HTMLInputElement;
    expect(words.value).toBe("URGENT");
    fireEvent.change(words, { target: { value: "URGENT, outage" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save rule" }));
    await waitFor(() =>
      expect(stored.rules?.[0]?.conditions.titleContains).toEqual(["URGENT", "outage"]),
    );
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Edit rule" })).toBeNull());

    const updatedFirst = ruleRows(container)[0] as HTMLElement;
    const enable = within(updatedFirst).getByLabelText("Enable rule") as HTMLInputElement;
    fireEvent.click(enable);
    await waitFor(() => expect(stored.rules?.[0]?.enabled).toBe(false));

    const countBefore = stored.rules?.length ?? 0;
    fireEvent.click(within(ruleRows(container)[1] as HTMLElement).getByRole("button", { name: "Delete rule" }));
    await waitFor(() => expect(stored.rules?.length).toBe(countBefore - 1));
  });


  it("reorders rules by dragging a row", async () => {
    const { container } = await renderPane();
    const original = (stored.rules ?? []).map((rule) => rule.id);
    const rows = ruleRows(container);
    const first = rows[0] as HTMLElement;
    const third = rows[2] as HTMLElement;
    vi.spyOn(third, "getBoundingClientRect").mockReturnValue({
      top: 0,
      bottom: 44,
      left: 0,
      right: 600,
      width: 600,
      height: 44,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);
    const transfer = {
      effectAllowed: "",
      dropEffect: "",
      setData: vi.fn(),
      getData: vi.fn(),
    };
    fireDrag(first, "dragstart", { dataTransfer: transfer });
    await waitFor(() => expect(first.classList.contains("dragging")).toBe(true));
    fireDrag(third, "dragover", { dataTransfer: transfer, clientY: 40 });
    await waitFor(() => expect(third.classList.contains("drop-after")).toBe(true));
    fireDrag(third, "drop", { dataTransfer: transfer, clientY: 40 });
    await waitFor(() =>
      expect((stored.rules ?? []).map((rule) => rule.id)).toEqual([
        original[1],
        original[2],
        original[0],
        ...original.slice(3),
      ]),
    );
  });

  it("reorders rules with Alt+ArrowDown and Alt+ArrowUp", async () => {
    const { container } = await renderPane();
    const original = (stored.rules ?? []).map((rule) => rule.id);
    const first = ruleRows(container)[0] as HTMLElement;
    fireEvent.keyDown(first, { key: "ArrowDown", altKey: true });
    await waitFor(() =>
      expect((stored.rules ?? []).map((rule) => rule.id)).toEqual([
        original[1],
        original[0],
        ...original.slice(2),
      ]),
    );
    const second = ruleRows(container)[1] as HTMLElement;
    fireEvent.keyDown(second, { key: "ArrowUp", altKey: true });
    await waitFor(() => expect((stored.rules ?? []).map((rule) => rule.id)).toEqual(original));
  });
});
