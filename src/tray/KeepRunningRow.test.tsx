import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { TrackingStatus } from "../bindings";

const mocks = vi.hoisted(() => ({
  trackingSettings: vi.fn(),
  trackingStatus: vi.fn(),
  requestActivityPermission: vi.fn(),
  keepRunning: vi.fn(),
  setKeepRunning: vi.fn(),
  appInfo: vi.fn(),
  trayAvailable: vi.fn(),
  listenStatus: vi.fn(),
  listenCache: vi.fn(),
}));

vi.mock("../bindings", () => ({
  commands: {
    trackingSettings: mocks.trackingSettings,
    trackingStatus: mocks.trackingStatus,
    requestActivityPermission: mocks.requestActivityPermission,
    keepRunning: mocks.keepRunning,
    setKeepRunning: mocks.setKeepRunning,
    appInfo: mocks.appInfo,
    trayAvailable: mocks.trayAvailable,
  },
  events: {
    trackingStatusChanged: { listen: mocks.listenStatus, emit: vi.fn() },
    cacheChanged: { listen: mocks.listenCache, emit: vi.fn() },
  },
}));

import { TrackingSettingsBlock } from "../settings/TrackingSettings";

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const trackingStatus: TrackingStatus = {
  mode: "off",
  recording: false,
  supported: true,
  accessibility: "allowed",
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.trackingStatus.mockResolvedValue({ status: "ok", data: trackingStatus });
  mocks.trackingSettings.mockResolvedValue({
    status: "error",
    error: { kind: "storage", message: "could not load settings" },
  });
  mocks.requestActivityPermission.mockResolvedValue({ status: "ok", data: trackingStatus });
  mocks.listenStatus.mockResolvedValue(() => {});
  mocks.listenCache.mockResolvedValue(() => {});
  mocks.setKeepRunning.mockImplementation((enabled: boolean) =>
    Promise.resolve({ status: "ok", data: enabled }),
  );
});

describe("Settings keep-running row", () => {
  it("is disabled with a neutral label until keepRunning and appInfo load, even when tracking settings fail", async () => {
    const keep = deferred<{ status: "ok"; data: boolean }>();
    const info = deferred<{ status: "ok"; data: { version: string; platform: "macos" } }>();
    mocks.keepRunning.mockReturnValue(keep.promise);
    mocks.appInfo.mockReturnValue(info.promise);
    mocks.trayAvailable.mockResolvedValue({ status: "ok", data: true });

    render(<TrackingSettingsBlock />);
    const neutral = (await screen.findByRole("switch", {
      name: "Keep running in the tray",
    })) as HTMLInputElement;
    expect(neutral.disabled).toBe(true);
    expect(neutral.checked).toBe(true);
    // The row is present even though trackingSettings returned an error.
    expect(document.querySelector(".ts-keep-running-row")).not.toBeNull();

    keep.resolve({ status: "ok", data: true });
    await waitFor(() => expect(mocks.keepRunning).toHaveBeenCalled());
    expect(neutral.disabled).toBe(true);
    expect(neutral.getAttribute("aria-label")).toBe("Keep running in the tray");

    info.resolve({ status: "ok", data: { version: "0.1.0", platform: "macos" } });
    const menuBar = (await screen.findByRole("switch", {
      name: "Keep running in the menu bar",
    })) as HTMLInputElement;
    await waitFor(() => expect(menuBar.disabled).toBe(false));

    fireEvent.click(menuBar);
    await waitFor(() => expect(mocks.setKeepRunning).toHaveBeenCalledWith(false));
    await waitFor(() => expect(menuBar.checked).toBe(false));
  });

  it("is disabled with a short note when no system tray is available", async () => {
    mocks.keepRunning.mockResolvedValue({ status: "ok", data: true });
    mocks.appInfo.mockResolvedValue({ status: "ok", data: { version: "0.1.0", platform: "linux" } });
    mocks.trayAvailable.mockResolvedValue({ status: "ok", data: false });

    render(<TrackingSettingsBlock />);
    const toggle = (await screen.findByRole("switch", {
      name: "Keep running in the system tray",
    })) as HTMLInputElement;
    await waitFor(() => expect(screen.getByText("No system tray found")).toBeTruthy());
    expect(toggle.disabled).toBe(true);
    expect(toggle.checked).toBe(true);
  });

  it("reverts the switch when saving fails", async () => {
    mocks.keepRunning.mockResolvedValue({ status: "ok", data: true });
    mocks.appInfo.mockResolvedValue({ status: "ok", data: { version: "0.1.0", platform: "macos" } });
    mocks.trayAvailable.mockResolvedValue({ status: "ok", data: true });
    mocks.setKeepRunning.mockResolvedValue({
      status: "error",
      error: { kind: "storage", message: "could not save" },
    });

    render(<TrackingSettingsBlock />);
    const toggle = (await screen.findByRole("switch", {
      name: "Keep running in the menu bar",
    })) as HTMLInputElement;
    await waitFor(() => expect(toggle.disabled).toBe(false));
    fireEvent.click(toggle);
    await waitFor(() => expect(mocks.setKeepRunning).toHaveBeenCalledWith(false));
    await waitFor(() => expect(toggle.checked).toBe(true));
  });
});
