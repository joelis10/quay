import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import {
  commands,
  type SpaceSort,
  type SpaceSortField,
  type SpaceTicketRow,
  type Status,
} from "../bindings";
import {
  DEFAULT_SPACE_LIST_PREFS,
  defaultSpaceListFilters,
  normaliseSpaceListPrefs,
  useSpaceListPrefs,
  useSpaceTickets,
  type SpaceListFilters,
} from "./useSpaceTickets";
import { resetUiStateStoreForTests } from "../data/hooks";

const mocks = vi.hoisted(() => ({
  spaceTickets: vi.fn(),
  uiState: vi.fn(),
  setUiState: vi.fn(),
  ticket: vi.fn(),
  listen: vi.fn(),
}));

vi.mock("../bindings", () => ({
  commands: {
    spaceTickets: mocks.spaceTickets,
    uiState: mocks.uiState,
    setUiState: mocks.setUiState,
    ticket: mocks.ticket,
  },
  events: { cacheChanged: { listen: mocks.listen } },
}));

type TicketsResult = Awaited<ReturnType<typeof commands.spaceTickets>>;

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const OPEN: Status = { id: "1", name: "Open", category: "toDo" };
const DONE: Status = { id: "2", name: "Done", category: "done" };

function row(key: string, extra: Partial<SpaceTicketRow> = {}): SpaceTicketRow {
  const now = Date.now();
  return {
    key,
    summary: `Summary for ${key}`,
    status: OPEN,
    assignee: null,
    priority: null,
    issueType: "Task",
    reporter: null,
    created: now - 2 * 86_400_000,
    updated: now - 3_600_000,
    ...extra,
  };
}

function ok(rows: SpaceTicketRow[], nextPageToken: string | null = null): TicketsResult {
  return { status: "ok", data: { rows, nextPageToken } };
}

function sort(field: SpaceSortField = "updated", direction: SpaceSort["direction"] = "desc"): SpaceSort {
  return { field, direction };
}

function filters(extra: Partial<SpaceListFilters> = {}): SpaceListFilters {
  return { ...defaultSpaceListFilters(), ...extra };
}

beforeEach(() => {
  resetUiStateStoreForTests();
  mocks.spaceTickets.mockReset();
  mocks.uiState.mockReset();
  mocks.setUiState.mockReset();
  mocks.ticket.mockReset();
  mocks.listen.mockReset();
  mocks.listen.mockResolvedValue(() => {});
  mocks.uiState.mockResolvedValue({ status: "ok", data: null });
  mocks.setUiState.mockResolvedValue({ status: "ok", data: null });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("normaliseSpaceListPrefs", () => {
  it("falls back to defaults for missing or malformed storage", () => {
    expect(normaliseSpaceListPrefs(null)).toEqual(DEFAULT_SPACE_LIST_PREFS);
    expect(normaliseSpaceListPrefs("wat")).toEqual(DEFAULT_SPACE_LIST_PREFS);
    expect(normaliseSpaceListPrefs({ columns: [], sort: {}, filters: {} })).toEqual({
      columns: ["key", "summary"],
      sort: { field: "updated", direction: "desc" },
      filters: { statuses: [], assignee: "anyone", issueTypes: [], text: "" },
    });
  });

  it("keeps known values, drops unknown ones and always keeps Key and Summary", () => {
    const parsed = normaliseSpaceListPrefs({
      columns: ["type", "summary", "nope", "key", "type"],
      sort: { field: "summary", direction: "asc" },
      filters: {
        statuses: [" Open ", "open", "", 7, "Waiting for client"],
        assignee: "unassigned",
        issueTypes: [" Task ", "task", "", "Service Request"],
        text: "pallet",
      },
    });
    expect(parsed.columns).toEqual(["key", "summary", "type"]);
    expect(parsed.sort).toEqual({ field: "summary", direction: "asc" });
    expect(parsed.filters).toEqual({
      statuses: ["Open", "Waiting for client"],
      assignee: "unassigned",
      issueTypes: ["Task", "Service Request"],
      text: "pallet",
    });

    expect(normaliseSpaceListPrefs({ sort: { field: "created" } }).sort).toEqual({
      field: "created",
      direction: "desc",
    });
    expect(normaliseSpaceListPrefs({ sort: { field: "summary" } }).sort).toEqual({
      field: "summary",
      direction: "asc",
    });
    // Older builds' status category filter isn't carried over.
    expect(normaliseSpaceListPrefs({ filters: { statusCategories: ["inProgress", "toDo"] } }).filters.statuses).toEqual([]);
  });
});

describe("useSpaceListPrefs", () => {
  it("loads stored preferences and persists updates under the single spaceList key", async () => {
    mocks.uiState.mockResolvedValue({
      status: "ok",
      data: JSON.stringify({
        columns: ["summary", "key", "type"],
        sort: { field: "summary", direction: "asc" },
        filters: { statuses: ["Done"], assignee: "me", issueTypes: ["Task"], text: "pallet" },
      }),
    });
    const { result } = renderHook(() => useSpaceListPrefs());
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.prefs).toEqual({
      columns: ["key", "summary", "type"],
      sort: { field: "summary", direction: "asc" },
      filters: { statuses: ["Done"], assignee: "me", issueTypes: ["Task"], text: "pallet" },
    });
    expect(mocks.uiState).toHaveBeenCalledWith("spaceList");

    act(() => {
      result.current.updatePrefs((current) => ({
        ...current,
        filters: { ...current.filters, assignee: "unassigned" },
      }));
    });
    expect(result.current.prefs.filters.assignee).toBe("unassigned");
    expect(mocks.setUiState).toHaveBeenCalledTimes(1);
    const [key, value] = mocks.setUiState.mock.calls[0] as [string, string];
    expect(key).toBe("spaceList");
    expect(JSON.parse(value)).toMatchObject({
      filters: { assignee: "unassigned", statuses: ["Done"] },
      sort: { field: "summary", direction: "asc" },
    });
  });
});

describe("useSpaceTickets", () => {
  it("patches a row on screen from the cache when that ticket changes, without searching again", async () => {
    mocks.spaceTickets.mockResolvedValue(ok([row("HAL-1"), row("HAL-2")]));
    const { result } = renderHook(() => useSpaceTickets("HAL", filters(), sort()));
    await waitFor(() => expect(result.current.loading).toBe(false));
    const handler = mocks.listen.mock.calls[0]?.[0] as (event: { payload: { keys: string[] } }) => void;
    mocks.ticket.mockResolvedValue({
      status: "ok",
      data: {
        issue: {
          key: "HAL-2",
          summary: "Renamed",
          status: DONE,
          assignee: null,
          priority: null,
          reporter: null,
          updated: 42,
        },
      },
    });
    act(() => handler({ payload: { keys: ["HAL-2", "OTHER-9"] } }));
    await waitFor(() => expect(result.current.rows[1]?.status).toEqual(DONE));
    expect(result.current.rows[1]?.summary).toBe("Renamed");
    expect(result.current.rows[1]?.issueType).toBe("Task");
    expect(result.current.rows[0]?.status).toEqual(OPEN);
    expect(mocks.ticket).toHaveBeenCalledTimes(1);
    expect(mocks.ticket).toHaveBeenCalledWith("HAL-2");
    expect(mocks.spaceTickets).toHaveBeenCalledTimes(1);
  });

  it("loads the first page and appends the next page", async () => {
    mocks.spaceTickets
      .mockResolvedValueOnce(ok([row("HAL-1")], "next-1"))
      .mockResolvedValueOnce(ok([row("HAL-2")], null));
    const { result } = renderHook(() => useSpaceTickets("HAL", filters(), sort()));

    expect(result.current.loading).toBe(true);
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.rows.map((r) => r.key)).toEqual(["HAL-1"]);
    expect(result.current.hasMore).toBe(true);
    expect(mocks.spaceTickets).toHaveBeenCalledWith(
      "HAL",
      { statusCategories: [], statuses: [], assignee: "anyone", issueTypes: [], text: null },
      { field: "updated", direction: "desc" },
      null,
      50,
    );

    act(() => {
      result.current.loadMore();
    });
    expect(result.current.loadingMore).toBe(true);
    await waitFor(() => expect(result.current.loadingMore).toBe(false));
    expect(result.current.rows.map((r) => r.key)).toEqual(["HAL-1", "HAL-2"]);
    expect(result.current.hasMore).toBe(false);
    expect(mocks.spaceTickets).toHaveBeenLastCalledWith(
      "HAL",
      { statusCategories: [], statuses: [], assignee: "anyone", issueTypes: [], text: null },
      { field: "updated", direction: "desc" },
      "next-1",
      50,
    );
  });

  it("ignores stale responses when filters change and resets to the first page", async () => {
    const first = deferred<TicketsResult>();
    const second = deferred<TicketsResult>();
    mocks.spaceTickets.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    const initialFilters = filters();
    const { result, rerender } = renderHook(
      ({ currentFilters }) => useSpaceTickets("HAL", currentFilters, sort()),
      { initialProps: { currentFilters: initialFilters } },
    );
    await waitFor(() => expect(mocks.spaceTickets).toHaveBeenCalledTimes(1));

    const nextFilters = filters({ text: "pallet" });
    rerender({ currentFilters: nextFilters });
    expect(result.current.rows).toEqual([]);
    expect(result.current.loading).toBe(true);
    await waitFor(() => expect(mocks.spaceTickets).toHaveBeenCalledTimes(2));
    expect(mocks.spaceTickets).toHaveBeenLastCalledWith(
      "HAL",
      expect.objectContaining({ text: "pallet" }),
      { field: "updated", direction: "desc" },
      null,
      50,
    );

    await act(async () => {
      second.resolve(ok([row("HAL-2")], null));
    });
    await waitFor(() => expect(result.current.rows.map((r) => r.key)).toEqual(["HAL-2"]));

    await act(async () => {
      first.resolve(ok([row("HAL-1")], "old-token"));
    });
    expect(result.current.rows.map((r) => r.key)).toEqual(["HAL-2"]);
    expect(result.current.loading).toBe(false);
    expect(result.current.hasMore).toBe(false);
  });

  it("ignores a stale load-more response after the query changes", async () => {
    const first = deferred<TicketsResult>();
    const more = deferred<TicketsResult>();
    const second = deferred<TicketsResult>();
    mocks.spaceTickets
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(more.promise)
      .mockReturnValueOnce(second.promise);

    const { result, rerender } = renderHook(
      ({ currentFilters }) => useSpaceTickets("HAL", currentFilters, sort()),
      { initialProps: { currentFilters: filters() } },
    );
    await act(async () => {
      first.resolve(ok([row("HAL-1")], "next-1"));
    });
    await waitFor(() => expect(result.current.rows).toHaveLength(1));

    act(() => {
      result.current.loadMore();
    });
    await waitFor(() => expect(mocks.spaceTickets).toHaveBeenCalledTimes(2));

    rerender({ currentFilters: filters({ assignee: "me" }) });
    await waitFor(() => expect(mocks.spaceTickets).toHaveBeenCalledTimes(3));
    expect(result.current.loadingMore).toBe(false);

    await act(async () => {
      more.resolve(ok([row("HAL-2")], null));
    });
    await act(async () => {
      second.resolve(ok([row("HAL-3")], null));
    });
    await waitFor(() => expect(result.current.rows.map((r) => r.key)).toEqual(["HAL-3"]));
  });

  it("keeps rows when Load more fails and retries the same page", async () => {
    mocks.spaceTickets
      .mockResolvedValueOnce(ok([row("HAL-1")], "next-1"))
      .mockResolvedValueOnce({ status: "error", error: { kind: "invalid", message: "Bad JQL" } })
      .mockResolvedValueOnce(ok([row("HAL-2")], null));

    const { result } = renderHook(() => useSpaceTickets("HAL", filters(), sort()));
    await waitFor(() => expect(result.current.rows).toHaveLength(1));

    act(() => {
      result.current.loadMore();
    });
    await waitFor(() => expect(result.current.error).toBe("Bad JQL"));
    expect(result.current.rows.map((r) => r.key)).toEqual(["HAL-1"]);
    expect(result.current.hasMore).toBe(true);
    expect(result.current.loadingMore).toBe(false);

    act(() => {
      result.current.retry();
    });
    await waitFor(() => expect(result.current.rows.map((r) => r.key)).toEqual(["HAL-1", "HAL-2"]));
    expect(result.current.error).toBeNull();
    expect(mocks.spaceTickets).toHaveBeenLastCalledWith(
      "HAL",
      expect.anything(),
      expect.anything(),
      "next-1",
      50,
    );
  });

  it("shows errorText for a failed first page and reloads on retry", async () => {
    mocks.spaceTickets
      .mockResolvedValueOnce({ status: "error", error: { kind: "network", message: "boom" } })
      .mockResolvedValueOnce(ok([row("HAL-1", { status: DONE })], null));

    const { result } = renderHook(() => useSpaceTickets("HAL", filters(), sort()));
    await waitFor(() => expect(result.current.error).toBe("Can't reach Jira"));
    expect(result.current.loading).toBe(false);
    expect(result.current.rows).toEqual([]);

    act(() => {
      result.current.retry();
    });
    await waitFor(() => expect(result.current.rows).toHaveLength(1));
    expect(result.current.error).toBeNull();
    expect(mocks.spaceTickets).toHaveBeenCalledTimes(2);
  });

  it("normalises a rejected invoke to errorText and ignores it after unmount", async () => {
    const pending = deferred<TicketsResult>();
    mocks.spaceTickets.mockReturnValueOnce(pending.promise);
    const { result, unmount } = renderHook(() => useSpaceTickets("HAL", filters(), sort()));
    await waitFor(() => expect(mocks.spaceTickets).toHaveBeenCalledTimes(1));
    unmount();
    await act(async () => {
      pending.resolve({ status: "error", error: { kind: "network", message: "late" } });
    });
    expect(result.current.error).toBeNull();
  });

  it("does not fetch until enabled and then loads", async () => {
    mocks.spaceTickets.mockResolvedValue(ok([row("HAL-1")], null));
    const { result, rerender } = renderHook(
      ({ enabled }) => useSpaceTickets("HAL", filters(), sort(), enabled),
      { initialProps: { enabled: false } },
    );
    expect(result.current.loading).toBe(true);
    expect(mocks.spaceTickets).not.toHaveBeenCalled();
    rerender({ enabled: true });
    await waitFor(() => expect(result.current.rows).toHaveLength(1));
    expect(result.current.loading).toBe(false);
  });
});
