import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CacheChanged, TempoWeek } from "../bindings";

const mocks = vi.hoisted(() => ({
  tempoConnection: vi.fn(),
  tempoWeek: vi.fn(),
  listenCache: vi.fn(),
  unlisten: vi.fn(),
  listener: null as ((event: { payload: CacheChanged }) => void) | null,
}));

vi.mock("../bindings", () => ({
  commands: {
    tempoConnection: mocks.tempoConnection,
    tempoWeek: mocks.tempoWeek,
  },
  events: {
    cacheChanged: { listen: mocks.listenCache },
  },
}));

import { useTimesheetWeek } from "./useTimesheetWeek";

function week(logged: number): TempoWeek {
  return {
    days: Array.from({ length: 7 }, (_, index) => ({
      date: `2026-12-${14 + index}`,
      loggedSeconds: index === 0 ? logged : 0,
      targetSeconds: index < 5 ? 27000 : 0,
      entries: [],
    })),
    loggedSeconds: logged,
    targetSeconds: 135000,
  };
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listener = null;
  mocks.listenCache.mockImplementation((cb: (event: { payload: CacheChanged }) => void) => {
    mocks.listener = cb;
    return Promise.resolve(mocks.unlisten);
  });
  mocks.tempoConnection.mockResolvedValue({
    status: "ok",
    data: { baseUrl: "https://api.tempo.io/4", lastSynced: 1000, lastError: null },
  });
  mocks.tempoWeek.mockResolvedValue({ status: "ok", data: week(3600) });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("useTimesheetWeek", () => {
  it("loads the connection and the requested week", async () => {
    const { result, unmount } = renderHook(() => useTimesheetWeek("2026-12-17"));
    expect(result.current.connected).toBeNull();
    expect(result.current.loading).toBe(true);
    await flush();
    expect(result.current.connected).toBe(true);
    expect(result.current.loading).toBe(false);
    expect(result.current.week?.loggedSeconds).toBe(3600);
    expect(mocks.tempoWeek).toHaveBeenCalledWith("2026-12-17");
    unmount();
  });

  it("reports not connected without asking for a week", async () => {
    mocks.tempoConnection.mockResolvedValue({ status: "ok", data: null });
    const { result, unmount } = renderHook(() => useTimesheetWeek("2026-12-17"));
    await flush();
    expect(result.current.connected).toBe(false);
    expect(result.current.week).toBeNull();
    expect(result.current.loading).toBe(false);
    expect(mocks.tempoWeek).not.toHaveBeenCalled();
    unmount();
  });

  it("reloads when worklogs change and cleans up its listener", async () => {
    const { result, unmount } = renderHook(() => useTimesheetWeek("2026-12-17"));
    await flush();
    await waitFor(() => expect(mocks.listener).not.toBeNull());
    mocks.tempoWeek.mockResolvedValue({ status: "ok", data: week(7200) });
    act(() => {
      mocks.listener?.({
        payload: { keys: [], queries: [], spaces: false, worklogs: true },
      });
    });
    await flush();
    expect(result.current.week?.loggedSeconds).toBe(7200);
    const calls = mocks.tempoWeek.mock.calls.length;
    act(() => {
      mocks.listener?.({
        payload: { keys: [], queries: [], spaces: true, worklogs: false },
      });
    });
    await flush();
    expect(mocks.tempoWeek.mock.calls.length).toBe(calls);
    unmount();
    expect(mocks.unlisten).toHaveBeenCalled();
  });

  it("ignores a stale week response when the date changes", async () => {
    let resolveFirst: (value: { status: "ok"; data: TempoWeek }) => void = () => {};
    mocks.tempoWeek.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
    );
    const { result, rerender, unmount } = renderHook(
      ({ date }: { date: string }) => useTimesheetWeek(date),
      { initialProps: { date: "2026-12-10" } },
    );
    await flush();
    expect(mocks.tempoWeek).toHaveBeenCalledWith("2026-12-10");
    mocks.tempoWeek.mockResolvedValue({ status: "ok", data: week(1800) });
    rerender({ date: "2026-12-17" });
    await flush();
    await waitFor(() => expect(result.current.week?.loggedSeconds).toBe(1800));
    await act(async () => {
      resolveFirst({ status: "ok", data: week(9999) });
    });
    expect(result.current.week?.loggedSeconds).toBe(1800);
    unmount();
  });

  it("surfaces a week load error and retries on reload", async () => {
    mocks.tempoWeek.mockResolvedValueOnce({
      status: "error",
      error: { kind: "network", message: "Can't reach Tempo" },
    });
    const { result, unmount } = renderHook(() => useTimesheetWeek("2026-12-17"));
    await flush();
    expect(result.current.error?.kind).toBe("network");
    expect(result.current.week).toBeNull();
    act(() => result.current.reload());
    await flush();
    expect(result.current.error).toBeNull();
    expect(result.current.week?.loggedSeconds).toBe(3600);
    unmount();
  });
});
