import { describe, expect, it } from "vitest";
import type { TrayActivity, TrackingStatus } from "../bindings";
import { createMockActivity } from "./mockActivity";

function todayString(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(
    now.getDate(),
  ).padStart(2, "0")}`;
}

describe("mock tray activity", () => {
  it("returns current activity and today's total while recording", async () => {
    const mock = createMockActivity({
      params: new URLSearchParams(),
      worst: false,
      macos: true,
    });
    const status = (await mock.handle("tracking_status", {})) as TrackingStatus;
    expect(status.recording).toBe(true);
    const tray = (await mock.handle("tray_activity", { date: todayString() })) as TrayActivity;
    expect(tray.current?.appName).toBe("Chrome");
    expect(tray.current?.title).toContain("HAL-479");
    expect(tray.current?.started).toBeLessThan(Date.now());
    expect(tray.todayTrackedMs).toBeGreaterThan(3_600_000);
  });

  it("pauses with ?tracking=paused and keeps today's total", async () => {
    const mock = createMockActivity({
      params: new URLSearchParams("tracking=paused"),
      worst: false,
      macos: true,
    });
    const status = (await mock.handle("tracking_status", {})) as TrackingStatus;
    expect(status.mode).toBe("onDemand");
    expect(status.recording).toBe(false);
    const tray = (await mock.handle("tray_activity", { date: todayString() })) as TrayActivity;
    expect(tray.current).toBeNull();
    expect(tray.todayTrackedMs).toBeGreaterThan(0);
  });

  it("shows app only and no title when ?tracking=denied", async () => {
    const mock = createMockActivity({
      params: new URLSearchParams("tracking=denied"),
      worst: false,
      macos: true,
    });
    const tray = (await mock.handle("tray_activity", { date: todayString() })) as TrayActivity;
    expect(tray.current?.appName).toBe("Chrome");
    expect(tray.current?.title).toBeNull();
  });

  it("shows off with no current activity and 0m today", async () => {
    const mock = createMockActivity({
      params: new URLSearchParams("tracking=off"),
      worst: false,
      macos: true,
    });
    const tray = (await mock.handle("tray_activity", { date: todayString() })) as TrayActivity;
    expect(tray.current).toBeNull();
    expect(tray.todayTrackedMs).toBe(0);
  });

  it("reports tray availability and honours ?tray=off", async () => {
    const available = createMockActivity({
      params: new URLSearchParams(),
      worst: false,
      macos: true,
    });
    expect(await available.handle("tray_available", {})).toBe(true);
    const missing = createMockActivity({
      params: new URLSearchParams("tray=off"),
      worst: false,
      macos: true,
    });
    expect(await missing.handle("tray_available", {})).toBe(false);
  });

  it("changes mode with set_tracking_mode while preserving other settings", async () => {
    const mock = createMockActivity({
      params: new URLSearchParams(),
      worst: false,
      macos: true,
    });
    const changed = (await mock.handle("set_tracking_mode", { mode: "onDemand" })) as {
      mode: string;
      idlePauseMinutes: number;
      retentionDays: number;
    };
    expect(changed.mode).toBe("onDemand");
    expect(changed.idlePauseMinutes).toBe(5);
    expect(changed.retentionDays).toBe(30);
    const status = (await mock.handle("tracking_status", {})) as TrackingStatus;
    expect(status.mode).toBe("onDemand");
    expect(status.recording).toBe(false);
  });

  it("defaults keep running on and saves changes", async () => {
    const mock = createMockActivity({
      params: new URLSearchParams(),
      worst: false,
      macos: true,
    });
    expect(await mock.handle("keep_running", {})).toBe(true);
    expect(await mock.handle("set_keep_running", { enabled: false })).toBe(false);
    expect(await mock.handle("keep_running", {})).toBe(false);
  });

  it("rejects an invalid date for tray_activity", async () => {
    const mock = createMockActivity({
      params: new URLSearchParams(),
      worst: false,
      macos: true,
    });
    await expect(mock.handle("tray_activity", { date: "17/12/2026" })).rejects.toMatchObject({
      kind: "invalid",
    });
  });
});
