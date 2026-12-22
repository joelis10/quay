import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { TrayActivity, TrackingMode, TrackingSettings, TrackingStatus } from "../bindings";

const statusListeners = vi.hoisted(
  () => [] as ((event: { payload: { status: TrackingStatus } }) => void)[],
);
const cacheListeners = vi.hoisted(
  () => [] as ((event: { payload: { activity?: boolean } }) => void)[],
);
const shownListeners = vi.hoisted(() => [] as ((event: { payload: Record<string, never> }) => void)[]);
const hiddenListeners = vi.hoisted(() => [] as ((event: { payload: Record<string, never> }) => void)[]);

const mocks = vi.hoisted(() => ({
  appInfo: vi.fn(),
  trackingStatus: vi.fn(),
  setTrackingRecording: vi.fn(),
  setTrackingMode: vi.fn(),
  trayActivity: vi.fn(),
  trayPopoverReady: vi.fn(),
  openMainWindow: vi.fn(),
  hideTrayPopover: vi.fn(),
  quitApp: vi.fn(),
  uiState: vi.fn(),
  listenStatus: vi.fn(),
  listenCache: vi.fn(),
  listenShown: vi.fn(),
  listenHidden: vi.fn(),
}));

vi.mock("../bindings", () => ({
  commands: {
    appInfo: mocks.appInfo,
    trackingStatus: mocks.trackingStatus,
    setTrackingRecording: mocks.setTrackingRecording,
    setTrackingMode: mocks.setTrackingMode,
    trayActivity: mocks.trayActivity,
    trayPopoverReady: mocks.trayPopoverReady,
    openMainWindow: mocks.openMainWindow,
    hideTrayPopover: mocks.hideTrayPopover,
    quitApp: mocks.quitApp,
    uiState: mocks.uiState,
  },
  events: {
    trackingStatusChanged: { listen: mocks.listenStatus, emit: vi.fn() },
    cacheChanged: { listen: mocks.listenCache, emit: vi.fn() },
    trayPopoverShown: { listen: mocks.listenShown, emit: vi.fn() },
    trayPopoverHidden: { listen: mocks.listenHidden, emit: vi.fn() },
  },
}));

import { TrayPopover } from "./TrayPopover";

let status: TrackingStatus;
let settings: TrackingSettings;
let activity: TrayActivity;
let platform: "macos" | "linux" | "other";

const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

function recordingFor(mode: TrackingMode, supported: boolean, onDemand: boolean): boolean {
  return supported && (mode === "automatic" || (mode === "onDemand" && onDemand));
}

beforeEach(() => {
  vi.clearAllMocks();
  statusListeners.length = 0;
  cacheListeners.length = 0;
  shownListeners.length = 0;
  hiddenListeners.length = 0;
  platform = "macos";
  status = {
    mode: "onDemand",
    recording: true,
    supported: true,
    accessibility: "allowed",
  };
  settings = {
    mode: "onDemand",
    shortcut: "⌥⌘T",
    idlePauseMinutes: 5,
    retentionDays: 30,
    shortestActivitySeconds: 60,
    readBrowserSites: false,
  };
  activity = {
    current: {
      appId: "com.google.Chrome",
      appName: "Chrome",
      title: "Driver app shows yesterday's routes · HAL-479",
      site: null,
      ticketKey: null,
      ticketSummary: null,
      started: Date.now() - 7 * 60_000,
    },
    todayTrackedMs: 2 * 3_600_000 + 7 * 60_000,
  };
  mocks.appInfo.mockImplementation(() =>
    Promise.resolve({ status: "ok", data: { version: "0.1.0", platform } }),
  );
  mocks.trackingStatus.mockImplementation(() =>
    Promise.resolve({ status: "ok", data: clone(status) }),
  );
  mocks.trayActivity.mockImplementation(() =>
    Promise.resolve({ status: "ok", data: clone(activity) }),
  );
  mocks.trayPopoverReady.mockResolvedValue({ status: "ok", data: null });
  mocks.uiState.mockResolvedValue({ status: "ok", data: null });
  mocks.setTrackingMode.mockImplementation((mode: TrackingMode) => {
    const previousMode = settings.mode;
    settings = { ...settings, mode };
    status = {
      ...status,
      mode,
      recording: recordingFor(
        mode,
        status.supported,
        mode === "onDemand" && previousMode === "onDemand" ? status.recording : false,
      ),
    };
    statusListeners.forEach((listener) => listener({ payload: { status: clone(status) } }));
    return Promise.resolve({ status: "ok", data: clone(settings) });
  });
  mocks.setTrackingRecording.mockImplementation((recording: boolean) => {
    if (settings.mode !== "onDemand") {
      return Promise.resolve({
        status: "error",
        error: { kind: "invalid", message: "Switch tracking to On demand first" },
      });
    }
    status = { ...status, recording };
    return Promise.resolve({ status: "ok", data: clone(status) });
  });
  mocks.openMainWindow.mockResolvedValue({ status: "ok", data: null });
  mocks.hideTrayPopover.mockResolvedValue({ status: "ok", data: null });
  mocks.quitApp.mockResolvedValue({ status: "ok", data: null });
  mocks.listenStatus.mockImplementation(
    (handler: (event: { payload: { status: TrackingStatus } }) => void) => {
      statusListeners.push(handler);
      return Promise.resolve(() => {});
    },
  );
  mocks.listenCache.mockImplementation(
    (handler: (event: { payload: { activity?: boolean } }) => void) => {
      cacheListeners.push(handler);
      return Promise.resolve(() => {});
    },
  );
  mocks.listenShown.mockImplementation(
    (handler: (event: { payload: Record<string, never> }) => void) => {
      shownListeners.push(handler);
      return Promise.resolve(() => {});
    },
  );
  mocks.listenHidden.mockImplementation(
    (handler: (event: { payload: Record<string, never> }) => void) => {
      hiddenListeners.push(handler);
      return Promise.resolve(() => {});
    },
  );
});

afterEach(() => {
  vi.useRealTimers();
});

function emitShown() {
  act(() => {
    shownListeners.forEach((listener) => listener({ payload: {} }));
  });
}

function emitHidden() {
  act(() => {
    hiddenListeners.forEach((listener) => listener({ payload: {} }));
  });
}

async function renderPopover() {
  const result = render(<TrayPopover />);
  await waitFor(() => expect(mocks.trayPopoverReady).toHaveBeenCalled());
  emitShown();
  await waitFor(() => expect(screen.queryByText("Checking")).toBeNull());
  return result;
}

describe("TrayPopover", () => {
  it("shows the current activity, elapsed time, today's total and pauses on demand recording", async () => {
    await renderPopover();
    expect(await screen.findByText("Chrome")).toBeTruthy();
    expect(screen.getByText("Recording")).toBeTruthy();
    expect(screen.getByText(/Driver app shows yesterday's routes/)).toBeTruthy();
    expect(screen.getByText(/Today/).textContent).toContain("2h 07m");
    expect(screen.getByText(/^7:0[0-2]$/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    await waitFor(() => expect(mocks.setTrackingRecording).toHaveBeenCalledWith(false));
    await waitFor(() => expect(screen.getByRole("button", { name: "Start" })).toBeTruthy());
    expect(screen.getByText("Paused")).toBeTruthy();
    expect(await screen.findByText("Nothing tracked")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(mocks.setTrackingRecording).toHaveBeenLastCalledWith(true));
  });

  it("updates Today's total and elapsed time while open", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-22T12:00:00Z"));
    const base = Date.now();
    activity = {
      current: {
        appId: "com.google.Chrome",
        appName: "Chrome",
        title: "Driver app shows yesterday's routes · HAL-479",
        site: null,
        ticketKey: null,
        ticketSummary: null,
        started: base - 5_000,
      },
      todayTrackedMs: 60_000,
    };
    render(<TrayPopover />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mocks.trayPopoverReady).toHaveBeenCalled();
    emitShown();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByText(/Today/).textContent).toContain("1m");
    expect(screen.getByText("0:05")).toBeTruthy();

    activity = { ...activity, todayTrackedMs: 120_000 };
    await act(async () => {
      vi.advanceTimersByTime(1000);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByText(/Today/).textContent).toContain("2m");
    expect(screen.getByText("0:06")).toBeTruthy();
  });

  it("starts polling from window focus if the shown event is missed", async () => {
    render(<TrayPopover />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mocks.trayPopoverReady).toHaveBeenCalled();
    expect(mocks.trayActivity).not.toHaveBeenCalled();

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(await screen.findByText("Chrome")).toBeTruthy();
    expect(mocks.trayActivity).toHaveBeenCalledTimes(1);
  });

  it("shows the site for a browser and the ticket when Quay is frontmost", async () => {
    const base = activity.current;
    if (!base) throw new Error("fixture has a current activity");
    activity = {
      ...activity,
      current: { ...base, site: "jira.halden.example", title: "Board" },
    };
    const { unmount } = await renderPopover();
    expect(await screen.findByText("jira.halden.example · Board")).toBeTruthy();
    unmount();

    activity = {
      ...activity,
      current: {
        ...base,
        appId: "app.quay.desktop",
        appName: "Quay",
        title: null,
        site: null,
        ticketKey: "HAL-482",
        ticketSummary: "Pallet scanner sync failing",
      },
    };
    await renderPopover();
    expect(await screen.findByText("HAL-482")).toBeTruthy();
    expect(screen.getByText("Pallet scanner sync failing")).toBeTruthy();
    expect(screen.queryByText("Quay")).toBeNull();
  });

  it("changes mode through the new set_tracking_mode command", async () => {
    await renderPopover();
    const group = screen.getByRole("group", { name: "Tracking mode" });
    expect(within(group).getByRole("button", { name: "On demand" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    fireEvent.click(within(group).getByRole("button", { name: "Automatic" }));
    await waitFor(() => expect(mocks.setTrackingMode).toHaveBeenCalledWith("automatic"));
    await waitFor(() =>
      expect(within(group).getByRole("button", { name: "Automatic" }).getAttribute("aria-pressed")).toBe(
        "true",
      ),
    );
    fireEvent.click(within(group).getByRole("button", { name: "Off" }));
    await waitFor(() => expect(mocks.setTrackingMode).toHaveBeenLastCalledWith("off"));
  });

  it("shows Off and starts Automatic from the Start control", async () => {
    status = {
      mode: "off",
      recording: false,
      supported: true,
      accessibility: "allowed",
    };
    settings = { ...settings, mode: "off" };
    activity = { current: null, todayTrackedMs: 0 };
    await renderPopover();
    expect(await screen.findByText("Tracking is off")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Off" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText(/Today/).textContent).toContain("0m");
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(mocks.setTrackingMode).toHaveBeenCalledWith("automatic"));
  });

  it("shows Accessibility-not-allowed as app only with Titles off", async () => {
    status = { ...status, accessibility: "notAllowed" };
    activity = {
      current: {
        appId: "com.google.Chrome",
        appName: "Chrome",
        title: null,
        started: Date.now() - 30_000,
      },
      todayTrackedMs: 60_000,
    };
    await renderPopover();
    expect(await screen.findByText("Chrome")).toBeTruthy();
    expect(screen.getAllByText("Titles off").length).toBeGreaterThan(0);
    expect(screen.getByText("No window title")).toBeTruthy();
    expect(screen.queryByText(/Driver app/)).toBeNull();
  });

  it("opens Quay, quits and handles Escape and the platform quit shortcut", async () => {
    const { unmount } = await renderPopover();
    fireEvent.click(screen.getByRole("button", { name: "Open Quay" }));
    expect(mocks.openMainWindow).toHaveBeenCalledTimes(1);
    const quit = screen.getByRole("button", { name: "Quit Quay" });
    expect(quit.getAttribute("title")).toBe("Quit Quay (⌘Q)");
    fireEvent.click(quit);
    expect(mocks.quitApp).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(mocks.hideTrayPopover).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(window, { key: "q", metaKey: true });
    expect(mocks.quitApp).toHaveBeenCalledTimes(2);
    fireEvent.keyDown(window, { key: "q", ctrlKey: true });
    expect(mocks.quitApp).toHaveBeenCalledTimes(2);
    unmount();
  });

  it("uses Ctrl+Q on Linux and updates from TrackingStatusChanged", async () => {
    platform = "linux";
    await renderPopover();
    expect(await screen.findByText("Chrome")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Quit Quay" }).getAttribute("title")).toBe(
      "Quit Quay (Ctrl+Q)",
    );
    fireEvent.keyDown(window, { key: "q", ctrlKey: true });
    expect(mocks.quitApp).toHaveBeenCalledTimes(1);
    act(() => {
      statusListeners.forEach((listener) =>
        listener({
          payload: {
            status: { mode: "off", recording: false, supported: true, accessibility: "allowed" },
          },
        }),
      );
    });
    expect(await screen.findByText("Tracking is off")).toBeTruthy();
  });

  it("shows an error when changing mode fails and keeps the controls stable", async () => {
    await renderPopover();
    mocks.setTrackingMode.mockResolvedValueOnce({
      status: "error",
      error: { kind: "invalid", message: "Couldn't save" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Automatic" }));
    expect(await screen.findByText("Couldn't save")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Pause" })).toBeTruthy();
  });

  it("shows unsupported state with the control disabled", async () => {
    status = { mode: "off", recording: false, supported: false, accessibility: "unsupported" };
    settings = { ...settings, mode: "off" };
    activity = { current: null, todayTrackedMs: 0 };
    await renderPopover();
    expect(await screen.findByText("Not supported")).toBeTruthy();
    expect(screen.getByText("Tracking isn't supported")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Start" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("stops the interval and cache refresh while hidden", async () => {
    vi.useFakeTimers();
    render(<TrayPopover />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mocks.trayPopoverReady).toHaveBeenCalled();
    expect(mocks.trayActivity).not.toHaveBeenCalled();

    act(() => {
      cacheListeners.forEach((listener) => listener({ payload: { activity: true } }));
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(mocks.trayActivity).not.toHaveBeenCalled();

    emitShown();
    await act(async () => {
      await Promise.resolve();
    });
    expect(mocks.trayActivity).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(1000);
      await Promise.resolve();
    });
    expect(mocks.trayActivity).toHaveBeenCalledTimes(2);

    act(() => {
      cacheListeners.forEach((listener) => listener({ payload: { activity: true } }));
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(mocks.trayActivity).toHaveBeenCalledTimes(3);

    emitHidden();
    act(() => {
      cacheListeners.forEach((listener) => listener({ payload: { activity: true } }));
    });
    await act(async () => {
      vi.advanceTimersByTime(3000);
      await Promise.resolve();
    });
    expect(mocks.trayActivity).toHaveBeenCalledTimes(3);
  });

  it("re-applies theme, accent and sidebar tint when shown", async () => {
    mocks.uiState.mockImplementation((key: string) => {
      if (key === "theme") return Promise.resolve({ status: "ok", data: '"dark"' });
      if (key === "accent") return Promise.resolve({ status: "ok", data: '"#ff0000"' });
      if (key === "sidebarTint") return Promise.resolve({ status: "ok", data: "false" });
      return Promise.resolve({ status: "ok", data: null });
    });
    await renderPopover();
    await waitFor(() => {
      expect(document.documentElement.dataset.theme).toBe("dark");
      expect(document.documentElement.dataset.sideTint).toBe("off");
    });
    const accentStyle = document.getElementById("quay-accent");
    expect(accentStyle?.textContent ?? "").toContain("#ff0000");
  });
});
