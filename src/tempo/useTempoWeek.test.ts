import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { CacheChanged, TempoConnection, TempoWeek } from "../bindings";
import { localDate } from "./format";

const mocks = vi.hoisted(() => ({
  tempoConnection: vi.fn(),
  tempoWeek: vi.fn(),
  listenCache: vi.fn(),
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

import { useTempoWeek } from "./useTempoWeek";

const connection: TempoConnection = {
  baseUrl: "https://api.tempo.io/4",
  lastSynced: 1000,
  lastError: null,
};

function makeWeek(logged = 20700): TempoWeek {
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

let listener: ((event: { payload: CacheChanged }) => void) | null = null;
const unlisten = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  listener = null;
  mocks.listenCache.mockImplementation((cb: (event: { payload: CacheChanged }) => void) => {
    listener = cb;
    return Promise.resolve(unlisten);
  });
  mocks.tempoConnection.mockResolvedValue({ status: "ok", data: connection });
  mocks.tempoWeek.mockResolvedValue({ status: "ok", data: makeWeek() });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("useTempoWeek", () => {
  it("starts unknown, then loads connection and the current week", async () => {
    const { result, unmount } = renderHook(() => useTempoWeek());
    expect(result.current.connected).toBeNull();
    expect(result.current.today).toBe(localDate());
    await flush();
    expect(Object.keys(result.current).sort()).toEqual(["connected", "today", "week"]);
    expect(result.current.connected).toBe(true);
    expect(result.current.week?.loggedSeconds).toBe(20700);
    expect(mocks.tempoConnection).toHaveBeenCalledTimes(1);
    expect(mocks.tempoWeek).toHaveBeenCalledWith(localDate());
    unmount();
  });

  it("reports not connected without asking for a week", async () => {
    mocks.tempoConnection.mockResolvedValue({ status: "ok", data: null });
    const { result, unmount } = renderHook(() => useTempoWeek());
    await flush();
    expect(result.current.connected).toBe(false);
    expect(result.current.week).toBeNull();
    expect(mocks.tempoWeek).not.toHaveBeenCalled();
    unmount();
  });

  it("reloads on worklogs cache changes and ignores others", async () => {
    const { result, unmount } = renderHook(() => useTempoWeek());
    await flush();
    expect(mocks.tempoConnection).toHaveBeenCalledTimes(1);
    expect(mocks.tempoWeek).toHaveBeenCalledTimes(1);
    expect(listener).not.toBeNull();

    act(() => listener?.({ payload: { keys: [], queries: [], spaces: true } }));
    await flush();
    expect(mocks.tempoConnection).toHaveBeenCalledTimes(1);
    expect(mocks.tempoWeek).toHaveBeenCalledTimes(1);

    const updated = makeWeek(39900);
    mocks.tempoWeek.mockResolvedValue({ status: "ok", data: updated });
    act(() => listener?.({ payload: { keys: [], queries: [], spaces: false, worklogs: true } }));
    await flush();
    expect(mocks.tempoConnection).toHaveBeenCalledTimes(2);
    expect(mocks.tempoWeek).toHaveBeenCalledTimes(2);
    expect(result.current.week?.loggedSeconds).toBe(39900);
    unmount();
  });

  it("rolls over at local midnight and reloads the new day's week", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 18, 23, 59, 0));
    const { result, unmount } = renderHook(() => useTempoWeek());
    await flush();
    expect(result.current.today).toBe("2026-12-18");
    expect(mocks.tempoWeek).toHaveBeenLastCalledWith("2026-12-18");
    expect(mocks.tempoWeek).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    await flush();
    expect(result.current.today).toBe("2026-12-19");
    expect(mocks.tempoWeek).toHaveBeenLastCalledWith("2026-12-19");
    expect(mocks.tempoWeek).toHaveBeenCalledTimes(2);
    unmount();
  });

  it("clears the midnight timer and unlistens on unmount", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 18, 12, 0, 0));
    const { unmount } = renderHook(() => useTempoWeek());
    await flush();
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
    expect(unlisten).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2 * 24 * 60 * 60 * 1000);
    });
    expect(mocks.tempoConnection).toHaveBeenCalledTimes(1);
    expect(mocks.tempoWeek).toHaveBeenCalledTimes(1);
  });

  it("shares one subscription across components", async () => {
    const first = renderHook(() => useTempoWeek());
    const second = renderHook(() => useTempoWeek());
    await flush();
    expect(mocks.tempoConnection).toHaveBeenCalledTimes(1);
    expect(mocks.tempoWeek).toHaveBeenCalledTimes(1);
    expect(mocks.listenCache).toHaveBeenCalledTimes(1);
    expect(first.result.current.connected).toBe(true);
    expect(second.result.current.connected).toBe(true);

    first.unmount();
    expect(unlisten).not.toHaveBeenCalled();
    second.unmount();
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it("unlistens when the listen promise resolves after unmount", async () => {
    let resolveListen: (un: () => void) => void = () => {};
    mocks.listenCache.mockReturnValue(
      new Promise((resolve) => {
        resolveListen = resolve;
      }),
    );
    const lateUnlisten = vi.fn();
    const { unmount } = renderHook(() => useTempoWeek());
    await waitFor(() => expect(mocks.listenCache).toHaveBeenCalled());
    unmount();
    await act(async () => {
      resolveListen(lateUnlisten);
    });
    expect(lateUnlisten).toHaveBeenCalledTimes(1);
  });
});
