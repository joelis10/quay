import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { Connection, SpaceSummary, SyncStatus } from "../bindings";

const mocks = vi.hoisted(() => ({
  connection: vi.fn(),
  dashboards: vi.fn(),
  spaces: vi.fn(),
  syncStatus: vi.fn(),
  uiState: vi.fn(),
  setUiState: vi.fn(),
  listenSync: vi.fn(),
  listenCache: vi.fn(),
}));

vi.mock("../bindings", () => ({
  commands: {
    connection: mocks.connection,
    dashboards: mocks.dashboards,
    spaces: mocks.spaces,
    syncStatus: mocks.syncStatus,
    uiState: mocks.uiState,
    setUiState: mocks.setUiState,
  },
  events: {
    syncStatus: { listen: mocks.listenSync },
    cacheChanged: { listen: mocks.listenCache },
  },
}));

import {
  errorText,
  resetUiStateStoreForTests,
  useCacheChanged,
  useConnection,
  useDashboards,
  useSpaces,
  useSyncStatus,
  useUiState,
} from "./hooks";

const connection: Connection = {
  site: "https://halden.atlassian.net/",
  email: "sam@halden.example",
  accountId: "acct-sam",
  displayName: "Sam Okafor",
  timeZone: "Europe/London",
};

const spaces: SpaceSummary[] = [
  {
    space: { id: "1", key: "HAL", name: "Halden Logistics" },
    colour: "#e4572e",
    source: "logo",
    count: 3,
  },
];

const idle: SyncStatus = { phase: "idle", lastSuccess: 100, error: null };

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  resetUiStateStoreForTests();
  mocks.listenSync.mockResolvedValue(() => {});
  mocks.listenCache.mockResolvedValue(() => {});
  mocks.setUiState.mockResolvedValue({ status: "ok", data: null });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("useConnection", () => {
  it("loads data and keeps the previous value while reloading", async () => {
    mocks.connection.mockResolvedValueOnce({ status: "ok", data: connection });
    const { result } = renderHook(() => useConnection());
    expect(result.current.loading).toBe(true);
    expect(result.current.data).toBeUndefined();
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.data).toEqual(connection);
    expect(result.current.error).toBeNull();

    let resolveSecond: (value: { status: "ok"; data: Connection | null }) => void = () => {};
    mocks.connection.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveSecond = resolve;
      }),
    );
    act(() => result.current.reload());
    await waitFor(() => expect(result.current.loading).toBe(true));
    expect(result.current.data).toEqual(connection);
    await act(async () => {
      resolveSecond({ status: "ok", data: null });
    });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.data).toBeNull();
    expect(mocks.connection).toHaveBeenCalledTimes(2);
  });

  it("exposes command errors and keeps prior data", async () => {
    mocks.connection.mockResolvedValueOnce({ status: "ok", data: connection });
    const { result } = renderHook(() => useConnection());
    await waitFor(() => expect(result.current.loading).toBe(false));
    mocks.connection.mockResolvedValueOnce({ status: "error", error: { kind: "network", message: "down" } });
    act(() => result.current.reload());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toEqual({ kind: "network", message: "down" });
    expect(result.current.data).toEqual(connection);
  });

  it("treats an error result on first load as an error with no data", async () => {
    mocks.connection.mockResolvedValue({ status: "error", error: { kind: "storage", message: "bad" } });
    const { result } = renderHook(() => useConnection());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.data).toBeUndefined();
    expect(result.current.error).toEqual({ kind: "storage", message: "bad" });
  });
});

describe("useDashboards", () => {
  it("reloads dashboards", async () => {
    mocks.dashboards
      .mockResolvedValueOnce({ status: "ok", data: [{ id: "support", name: "Support desk", panels: [] }] })
      .mockResolvedValueOnce({ status: "ok", data: [{ id: "support", name: "Renamed", panels: [] }] });
    const { result } = renderHook(() => useDashboards());
    await waitFor(() => expect(result.current.data?.[0]?.name).toBe("Support desk"));
    act(() => result.current.reload());
    await waitFor(() => expect(result.current.data?.[0]?.name).toBe("Renamed"));
    expect(mocks.dashboards).toHaveBeenCalledTimes(2);
  });
});

describe("useSyncStatus", () => {
  it("loads initial status and follows live syncStatus events", async () => {
    const unlisten = vi.fn();
    let listener: ((event: { payload: SyncStatus }) => void) | null = null;
    mocks.listenSync.mockImplementation((cb: (event: { payload: SyncStatus }) => void) => {
      listener = cb;
      return Promise.resolve(unlisten);
    });
    mocks.syncStatus.mockResolvedValue({ status: "ok", data: idle });
    const { result, unmount } = renderHook(() => useSyncStatus());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.data).toEqual(idle);
    await waitFor(() => expect(listener).not.toBeNull());

    act(() => listener?.({ payload: { phase: "syncing", lastSuccess: 100, error: null } }));
    expect(result.current.data?.phase).toBe("syncing");
    act(() => listener?.({ payload: { phase: "error", lastSuccess: 100, error: "boom" } }));
    expect(result.current.data?.error).toBe("boom");

    unmount();
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it("unlistens when unmounted before the listen promise resolves", async () => {
    const unlisten = vi.fn();
    let resolveListen: (un: () => void) => void = () => {};
    mocks.listenSync.mockReturnValue(
      new Promise((resolve) => {
        resolveListen = resolve;
      }),
    );
    mocks.syncStatus.mockReturnValue(new Promise(() => {}));
    const { unmount } = renderHook(() => useSyncStatus());
    unmount();
    await act(async () => {
      resolveListen(unlisten);
    });
    expect(unlisten).toHaveBeenCalledTimes(1);
  });
});

describe("useCacheChanged and useSpaces", () => {
  it("delivers cacheChanged payloads and unlistens on unmount", async () => {
    const unlisten = vi.fn();
    let listener: ((event: { payload: { keys: string[]; queries: string[]; spaces: boolean } }) => void) | null = null;
    mocks.listenCache.mockImplementation(
      (cb: (event: { payload: { keys: string[]; queries: string[]; spaces: boolean } }) => void) => {
        listener = cb;
        return Promise.resolve(unlisten);
      },
    );
    const cb = vi.fn();
    const { unmount } = renderHook(() => useCacheChanged(cb));
    await waitFor(() => expect(listener).not.toBeNull());
    const payload = { keys: ["space:HAL"], queries: [], spaces: true };
    act(() => listener?.({ payload }));
    expect(cb).toHaveBeenCalledWith(payload);
    unmount();
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it("unlistens when unmounted before the listen promise resolves", async () => {
    const unlisten = vi.fn();
    let resolveListen: (un: () => void) => void = () => {};
    mocks.listenCache.mockReturnValue(
      new Promise((resolve) => {
        resolveListen = resolve;
      }),
    );
    const { unmount } = renderHook(() => useCacheChanged(() => {}));
    unmount();
    await act(async () => {
      resolveListen(unlisten);
    });
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it("reloads spaces on a debounced cacheChanged event", async () => {
    vi.useFakeTimers();
    let listener: ((event: { payload: { keys: string[]; queries: string[]; spaces: boolean } }) => void) | null = null;
    mocks.listenCache.mockImplementation(
      (cb: (event: { payload: { keys: string[]; queries: string[]; spaces: boolean } }) => void) => {
        listener = cb;
        return Promise.resolve(() => {});
      },
    );
    mocks.spaces.mockResolvedValue({ status: "ok", data: spaces });
    const { result, unmount } = renderHook(() => useSpaces());
    await flush();
    expect(mocks.spaces).toHaveBeenCalledTimes(1);
    expect(result.current.data).toEqual(spaces);
    expect(listener).not.toBeNull();

    await act(async () => {
      listener?.({ payload: { keys: [], queries: [], spaces: true } });
      listener?.({ payload: { keys: [], queries: [], spaces: false } });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(299);
    });
    expect(mocks.spaces).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
      await Promise.resolve();
    });
    expect(mocks.spaces).toHaveBeenCalledTimes(2);

    await act(async () => {
      listener?.({ payload: { keys: [], queries: [], spaces: true } });
    });
    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(mocks.spaces).toHaveBeenCalledTimes(2);
  });
});

describe("useUiState", () => {
  it("loads saved JSON and persists updates", async () => {
    mocks.uiState.mockResolvedValue({ status: "ok", data: JSON.stringify({ a: 1 }) });
    const { result } = renderHook(() => useUiState("test", { a: 0 }));
    await waitFor(() => expect(result.current[0]).toEqual({ a: 1 }));
    expect(mocks.uiState).toHaveBeenCalledWith("test");

    act(() => result.current[1]({ a: 2 }));
    expect(result.current[0]).toEqual({ a: 2 });
    expect(mocks.setUiState).toHaveBeenCalledWith("test", JSON.stringify({ a: 2 }));

    act(() => result.current[1]((prev) => ({ a: prev.a + 1 })));
    expect(result.current[0]).toEqual({ a: 3 });
    expect(mocks.setUiState).toHaveBeenLastCalledWith("test", JSON.stringify({ a: 3 }));
  });

  it("uses the fallback for null or invalid stored text", async () => {
    mocks.uiState.mockResolvedValueOnce({ status: "ok", data: null });
    const first = renderHook(() => useUiState("k1", "fallback"));
    await flush();
    expect(first.result.current[0]).toBe("fallback");

    mocks.uiState.mockResolvedValueOnce({ status: "ok", data: "not json" });
    const second = renderHook(() => useUiState("k2", 42));
    await flush();
    expect(second.result.current[0]).toBe(42);
  });

  it("shares one value and one load across subscribers with the same key", async () => {
    mocks.uiState.mockResolvedValue({ status: "ok", data: JSON.stringify(1) });
    const first = renderHook(() => useUiState("shared", 0));
    const second = renderHook(() => useUiState("shared", 0));
    await waitFor(() => expect(first.result.current[2]).toBe(true));
    await waitFor(() => expect(second.result.current[2]).toBe(true));
    expect(first.result.current[0]).toBe(1);
    expect(second.result.current[0]).toBe(1);
    expect(mocks.uiState).toHaveBeenCalledTimes(1);

    act(() => first.result.current[1]((prev) => prev + 1));
    expect(first.result.current[0]).toBe(2);
    expect(second.result.current[0]).toBe(2);
    expect(mocks.setUiState).toHaveBeenLastCalledWith("shared", JSON.stringify(2));

    act(() => second.result.current[1](9));
    expect(first.result.current[0]).toBe(9);
    expect(second.result.current[0]).toBe(9);
    expect(mocks.setUiState).toHaveBeenLastCalledWith("shared", JSON.stringify(9));
  });

  it("does not overwrite an early local write with a late load", async () => {
    let resolveLoad: (value: { status: "ok"; data: string }) => void = () => {};
    mocks.uiState.mockReturnValue(
      new Promise((resolve) => {
        resolveLoad = resolve;
      }),
    );
    const { result } = renderHook(() => useUiState("late", "fallback"));
    await waitFor(() => expect(mocks.uiState).toHaveBeenCalledWith("late"));
    expect(result.current[2]).toBe(false);

    act(() => result.current[1]("local"));
    expect(result.current[0]).toBe("local");
    expect(mocks.setUiState).toHaveBeenCalledWith("late", JSON.stringify("local"));

    await act(async () => {
      resolveLoad({ status: "ok", data: JSON.stringify("remote") });
      await Promise.resolve();
    });
    expect(result.current[0]).toBe("local");
    expect(result.current[2]).toBe(true);
  });

  it("keeps the remaining subscriber working when one unmounts", async () => {
    let resolveLoad: (value: { status: "ok"; data: string }) => void = () => {};
    mocks.uiState.mockReturnValue(
      new Promise((resolve) => {
        resolveLoad = resolve;
      }),
    );
    const first = renderHook(() => useUiState("shared-unmount", "fallback"));
    const second = renderHook(() => useUiState("shared-unmount", "fallback"));
    await waitFor(() => expect(mocks.uiState).toHaveBeenCalledTimes(1));
    first.unmount();

    await act(async () => {
      resolveLoad({ status: "ok", data: JSON.stringify("loaded") });
      await Promise.resolve();
    });
    expect(second.result.current[0]).toBe("loaded");
    expect(second.result.current[2]).toBe(true);

    act(() => second.result.current[1]("changed"));
    expect(second.result.current[0]).toBe("changed");
    expect(mocks.setUiState).toHaveBeenLastCalledWith("shared-unmount", JSON.stringify("changed"));
    expect(mocks.uiState).toHaveBeenCalledTimes(1);
  });

  it("keeps different keys independent", async () => {
    mocks.uiState.mockImplementation((key: string) =>
      Promise.resolve({
        status: "ok" as const,
        data: key === "one" ? JSON.stringify("first") : JSON.stringify("second"),
      }),
    );
    const first = renderHook(() => useUiState("one", ""));
    const second = renderHook(() => useUiState("two", ""));
    await waitFor(() => expect(first.result.current[2]).toBe(true));
    await waitFor(() => expect(second.result.current[2]).toBe(true));
    expect(first.result.current[0]).toBe("first");
    expect(second.result.current[0]).toBe("second");
    expect(mocks.uiState).toHaveBeenCalledTimes(2);

    act(() => first.result.current[1]("updated"));
    expect(first.result.current[0]).toBe("updated");
    expect(second.result.current[0]).toBe("second");
    expect(mocks.setUiState).toHaveBeenCalledWith("one", JSON.stringify("updated"));
  });
});

describe("errorText", () => {
  it("maps command errors to short copy", () => {
    expect(errorText({ kind: "auth", message: "x" })).toBe("Jira rejected the email or token");
    expect(errorText({ kind: "network", message: "x" })).toBe("Can't reach Jira");
    expect(errorText({ kind: "invalid", message: "Bad site URL" })).toBe("Bad site URL");
    expect(errorText({ kind: "keychain", message: "x" })).toBe("Keychain unavailable");
    expect(errorText({ kind: "notConnected" })).toBe("Not connected");
    expect(errorText({ kind: "storage", message: "disk full" })).toBe("disk full");
  });
});
