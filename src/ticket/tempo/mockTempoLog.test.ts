import { afterEach, describe, expect, it, vi } from "vitest";
import { clearMocks } from "@tauri-apps/api/mocks";
import { commands } from "../../bindings";
import { installMockBackend } from "../../dev/mockBackend";

afterEach(() => {
  clearMocks();
  window.localStorage.clear();
  window.history.replaceState({}, "", "/");
  vi.useRealTimers();
});

function todayString(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

describe("dev mock Tempo logging", () => {
  it("serves fictional worklogs on HAL-482 and HAL-100", async () => {
    installMockBackend();
    const hal = await commands.ticketTempo("HAL-482");
    expect(hal.status).toBe("ok");
    if (hal.status !== "ok") throw new Error("no ticket tempo");
    expect(hal.data.connected).toBe(true);
    expect(hal.data.totalSeconds).toBe(8100);
    expect(hal.data.entries.map((item) => item.description)).toEqual([
      "Webhook retry backoff",
      "Reproduced on LDS-04",
    ]);
    expect(hal.data.entries[0]?.durationSeconds).toBe(3300);

    const hundred = await commands.ticketTempo("HAL-100");
    if (hundred.status !== "ok") throw new Error("no HAL-100 tempo");
    expect(hundred.data.totalSeconds).toBe(4500);
    expect(hundred.data.entries.map((item) => item.description)).toEqual([
      "Depot code check",
      "Scanner sync logs",
    ]);
  });

  it("is not connected with ?tempo=off", async () => {
    window.history.replaceState({}, "", "/?tempo=off");
    installMockBackend();
    const tempo = await commands.ticketTempo("HAL-482");
    expect(tempo).toEqual({
      status: "ok",
      data: { connected: false, totalSeconds: 0, entries: [] },
    });
    const written = await commands.logTime("HAL-482", {
      date: todayString(),
      startTime: "15:05",
      seconds: 3900,
      description: "Should not save",
    });
    expect(written).toEqual({
      status: "error",
      error: { kind: "notConnected" },
    });
  });

  it("logs into the ticket list and Today in Tempo, waits, and rejects descriptions containing fail", async () => {
    installMockBackend();
    const today = todayString();
    const before = await commands.tempoWeek(today);
    if (before.status !== "ok") throw new Error("no week");
    const beforeCount = before.data.days.find((day) => day.date === today)?.entries.length;

    const started = Date.now();
    const result = await commands.logTime("HAL-482", {
      date: today,
      startTime: "15:05",
      seconds: 3900,
      description: "Webhook retry backoff",
    });
    expect(Date.now() - started).toBeGreaterThanOrEqual(450);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") throw new Error("log failed");
    expect(result.data.totalSeconds).toBe(8100 + 3900);
    expect(result.data.entries[0]?.description).toBe("Webhook retry backoff");
    expect(result.data.entries[0]?.durationSeconds).toBe(3900);
    expect(result.data.entries[0]?.started).toBe(
      Date.UTC(
        Number(today.slice(0, 4)),
        Number(today.slice(5, 7)) - 1,
        Number(today.slice(8, 10)),
        15,
        5,
      ),
    );

    const after = await commands.tempoWeek(today);
    if (after.status !== "ok") throw new Error("no week");
    const todayDay = after.data.days.find((day) => day.date === today);
    expect(todayDay?.entries).toHaveLength((beforeCount ?? 0) + 1);
    expect(
      todayDay?.entries.some(
        (item) => item.description === "Webhook retry backoff" && item.durationSeconds === 3900,
      ),
    ).toBe(true);

    const failed = await commands.logTime("HAL-482", {
      date: today,
      startTime: "15:05",
      seconds: 3900,
      description: "Please fail this one",
    });
    expect(failed).toEqual({
      status: "error",
      error: { kind: "invalid", message: "Tempo rejected the worklog" },
    });
    const unchanged = await commands.ticketTempo("HAL-482");
    if (unchanged.status !== "ok") throw new Error("no ticket tempo");
    expect(unchanged.data.totalSeconds).toBe(8100 + 3900);
  });
});
