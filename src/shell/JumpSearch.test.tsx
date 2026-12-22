import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type {
  CommandError,
  JumpSearchResult,
  JumpSearchSpace,
  JumpSearchTicket,
  Platform,
} from "../bindings";
import { resetSpaceLogosForTests } from "../ui/spaceLogos";
import { JumpSearch } from "./JumpSearch";

const mocks = vi.hoisted(() => ({
  searchJump: vi.fn(),
  searchJumpRemote: vi.fn(),
  spaceLogos: vi.fn(),
  listenCache: vi.fn(),
}));

vi.mock("../bindings", () => ({
  commands: {
    searchJump: mocks.searchJump,
    searchJumpRemote: mocks.searchJumpRemote,
    spaceLogos: mocks.spaceLogos,
  },
  events: {
    cacheChanged: { listen: mocks.listenCache },
  },
}));

type Result = { status: "ok"; data: JumpSearchResult } | { status: "error"; error: CommandError };

const OPEN = { id: "1", name: "Open", category: "toDo" as const };

function ticket(
  key: string,
  summary = "Summary",
  status: JumpSearchTicket["status"] = OPEN,
): JumpSearchTicket {
  return { key, summary, status, spaceColour: "#e4572e" };
}

function space(key: string, name: string): JumpSearchSpace {
  return { key, name, colour: "#2e7dbd" };
}

function ok(data: JumpSearchResult): Promise<Result> {
  return Promise.resolve({ status: "ok", data });
}

function renderSearch(overrides: {
  activeId?: string;
  platform?: Platform;
  collapsed?: boolean;
} = {}) {
  const onSelect = vi.fn();
  const onSearch = vi.fn();
  const utils = render(
    <JumpSearch
      activeId={overrides.activeId ?? "dash:support"}
      platform={overrides.platform ?? "macos"}
      collapsed={overrides.collapsed}
      onSelect={onSelect}
      onSearch={onSearch}
    />,
  );
  return { ...utils, onSelect, onSearch };
}

function openAndType(value: string) {
  fireEvent.click(document.querySelector(".side-search") as HTMLElement);
  const input = screen.getByRole("combobox", { name: "Jump to ticket or Space" });
  fireEvent.change(input, { target: { value } });
  return input;
}

beforeEach(() => {
  vi.clearAllMocks();
  resetSpaceLogosForTests();
  mocks.searchJump.mockResolvedValue({
    status: "ok",
    data: { tickets: [], spaces: [] },
  } satisfies Result);
  mocks.searchJumpRemote.mockResolvedValue({ status: "ok", data: [] } satisfies RemoteResult);
  mocks.spaceLogos.mockResolvedValue({ status: "ok", data: [] });
  mocks.listenCache.mockResolvedValue(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  resetSpaceLogosForTests();
});

describe("JumpSearch opening and shortcuts", () => {
  it("opens and focuses the input when the search box is clicked", () => {
    const { onSearch } = renderSearch();
    const trigger = document.querySelector(".side-search") as HTMLElement;
    expect(trigger.textContent).toContain("Jump to ticket or Space");
    expect(trigger.querySelector("kbd")?.textContent).toBe("⌘K");
    fireEvent.click(trigger);
    const input = screen.getByRole("combobox", { name: "Jump to ticket or Space" });
    expect(document.activeElement).toBe(input);
    expect(onSearch).toHaveBeenCalledTimes(1);
    expect(trigger.classList.contains("open")).toBe(true);
  });

  it("focuses the field on Cmd+K on macOS and Ctrl+K elsewhere", () => {
    const mac = renderSearch({ platform: "macos" });
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    expect(document.activeElement).toBe(
      screen.getByRole("combobox", { name: "Jump to ticket or Space" }),
    );
    expect(mac.onSearch).toHaveBeenCalledTimes(1);
    mac.unmount();

    renderSearch({ platform: "linux" });
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    expect(screen.queryByRole("combobox", { name: "Jump to ticket or Space" })).toBeNull();
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    expect(document.activeElement).toBe(
      screen.getByRole("combobox", { name: "Jump to ticket or Space" }),
    );
  });

  it("does not hijack Cmd+K inside the rich text editor", () => {
    renderSearch();
    const editor = document.createElement("div");
    editor.setAttribute("contenteditable", "true");
    document.body.appendChild(editor);
    editor.focus();
    fireEvent.keyDown(editor, { key: "k", metaKey: true });
    expect(screen.queryByRole("combobox", { name: "Jump to ticket or Space" })).toBeNull();
    expect(document.activeElement).toBe(editor);
    editor.remove();
  });
});

describe("JumpSearch results and ranking display", () => {
  it("shows tickets before Spaces with the required row content", async () => {
    mocks.searchJump.mockReturnValue(
      ok({
        tickets: [ticket("HAL-100", "Scanner sync logs", { id: "2", name: "In progress", category: "inProgress" })],
        spaces: [space("HAL", "Halden Logistics"), space("BRT", "Brightwell Foods")],
      }),
    );
    renderSearch();
    openAndType("hal");
    const listbox = await screen.findByRole("listbox", { name: "Search results" });
    expect(mocks.searchJump).toHaveBeenCalledWith("hal", 8, 4, null);
    const headings = Array.from(listbox.querySelectorAll(".jump-group-title")).map(
      (node) => node.textContent,
    );
    expect(headings).toEqual(["Tickets", "Spaces"]);
    const options = Array.from(listbox.querySelectorAll('[role="option"]'));
    expect(options.map((node) => node.textContent)).toEqual([
      "HAL-100Scanner sync logsIn progress",
      "Halden Logistics",
      "Brightwell Foods",
    ]);

    const ticketOption = options[0] as HTMLElement;
    const key = ticketOption.querySelector(".key") as HTMLElement;
    expect(key.textContent).toBe("HAL-100");
    expect(key.style.getPropertyValue("--c")).toBe("#e4572e");
    const summary = ticketOption.querySelector(".jump-summary") as HTMLElement;
    expect(summary.textContent).toBe("Scanner sync logs");
    expect(summary.getAttribute("title")).toBe("Scanner sync logs");
    expect(ticketOption.querySelector(".jump-status")?.textContent).toBe("In progress");
    const spaceOption = options[1] as HTMLElement;
    expect(spaceOption.querySelector(".swatch")).not.toBeNull();
    expect(spaceOption.querySelector(".jump-space-name")?.textContent).toBe("Halden Logistics");
  });

  it("hides empty headings and shows No matches for empty results", async () => {
    const { unmount } = renderSearch();
    mocks.searchJump.mockReturnValueOnce(ok({ tickets: [ticket("HAL-1")], spaces: [] }));
    openAndType("hal");
    await screen.findByRole("listbox");
    expect(screen.getByRole("group", { name: "Tickets" })).toBeTruthy();
    expect(screen.queryByRole("group", { name: "Spaces" })).toBeNull();
    unmount();

    mocks.searchJump.mockReturnValueOnce(ok({ tickets: [], spaces: [space("HAL", "Halden Logistics")] }));
    renderSearch();
    openAndType("hal");
    await screen.findByRole("listbox");
    expect(screen.queryByRole("group", { name: "Tickets" })).toBeNull();
    expect(screen.getByRole("group", { name: "Spaces" })).toBeTruthy();
    expect(screen.queryByText("No matches")).toBeNull();
  });

  it("shows No matches when both groups are empty", async () => {
    mocks.searchJump.mockReturnValue(ok({ tickets: [], spaces: [] }));
    renderSearch();
    openAndType("zzz");
    await screen.findByRole("listbox");
    expect(screen.getByText("No matches")).toBeTruthy();
    expect(screen.queryByRole("group")).toBeNull();
  });

  it("offers an Open row for an uncached exact key and opens it", async () => {
    mocks.searchJump.mockReturnValue(ok({ tickets: [], spaces: [] }));
    const { onSelect } = renderSearch();
    openAndType("hal-123");
    await screen.findByRole("listbox");
    const option = screen.getByRole("option");
    expect(option.textContent).toBe("Open HAL-123");
    fireEvent.click(option);
    expect(onSelect).toHaveBeenCalledWith("ticket:HAL-123");
    expect(screen.queryByRole("combobox")).toBeNull();
  });

  it("passes the current Space to the command for bare numbers", async () => {
    const { unmount } = renderSearch({ activeId: "space:HAL" });
    openAndType("100");
    await waitFor(() =>
      expect(mocks.searchJump).toHaveBeenCalledWith("100", 8, 4, "HAL"),
    );
    unmount();

    mocks.searchJump.mockClear();
    renderSearch({ activeId: "ticket:BRT-5" });
    openAndType("100");
    await waitFor(() =>
      expect(mocks.searchJump).toHaveBeenCalledWith("100", 8, 4, "BRT"),
    );
  });
});

describe("JumpSearch keyboard and closing", () => {
  it("moves with arrows across both groups and opens with Enter", async () => {
    mocks.searchJump.mockReturnValue(
      ok({
        tickets: [ticket("HAL-1", "One"), ticket("HAL-2", "Two")],
        spaces: [space("HAL", "Halden Logistics")],
      }),
    );
    const { onSelect } = renderSearch();
    const input = openAndType("hal");
    await screen.findByRole("listbox");
    const listbox = screen.getByRole("listbox");
    const ids = Array.from(listbox.querySelectorAll('[role="option"]')).map((node) => node.id);
    expect(input.getAttribute("role")).toBe("combobox");
    expect(input.getAttribute("aria-expanded")).toBe("true");
    expect(input.getAttribute("aria-controls")).toBe(listbox.id);
    expect(input.getAttribute("aria-activedescendant")).toBe(ids[0]);
    expect(listbox.querySelector(`#${ids[0]}`)?.getAttribute("aria-selected")).toBe("true");

    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input.getAttribute("aria-activedescendant")).toBe(ids[1]);
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input.getAttribute("aria-activedescendant")).toBe(ids[2]);
    expect(listbox.querySelector(`#${ids[2]}`)?.textContent).toBe("Halden Logistics");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input.getAttribute("aria-activedescendant")).toBe(ids[0]);
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(input.getAttribute("aria-activedescendant")).toBe(ids[2]);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith("space:HAL");
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(document.activeElement).toBe(document.querySelector(".side-search"));
  });

  it("opens the active ticket on Enter and skips modifier Enter", async () => {
    mocks.searchJump.mockReturnValue(
      ok({ tickets: [ticket("HAL-1", "One"), ticket("HAL-2", "Two")], spaces: [] }),
    );
    const { onSelect } = renderSearch();
    const input = openAndType("hal");
    await screen.findByRole("listbox");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter", metaKey: true });
    expect(onSelect).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith("ticket:HAL-2");
  });

  it("clears on the first Escape and closes with focus returned on the second", async () => {
    mocks.searchJump.mockReturnValue(ok({ tickets: [ticket("HAL-1", "One")], spaces: [] }));
    renderSearch();
    const input = openAndType("hal");
    await screen.findByRole("listbox");
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.getByRole("combobox")).toBe(input);
    expect((input as HTMLInputElement).value).toBe("");
    expect(screen.queryByRole("listbox")).toBeNull();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(document.activeElement).toBe(document.querySelector(".side-search"));
  });

  it("does not trap Tab and closes when focus leaves", async () => {
    mocks.searchJump.mockReturnValue(ok({ tickets: [ticket("HAL-1", "One")], spaces: [] }));
    renderSearch();
    const input = openAndType("hal");
    await screen.findByRole("listbox");
    expect(fireEvent.keyDown(input, { key: "Tab" })).toBe(true);
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    fireEvent.blur(input, { relatedTarget: outside });
    expect(screen.queryByRole("combobox")).toBeNull();
    outside.remove();
  });

  it("closes on an outside pointer press and on choosing a result", async () => {
    mocks.searchJump.mockReturnValue(ok({ tickets: [ticket("HAL-1", "One")], spaces: [] }));
    const { unmount } = renderSearch();
    openAndType("hal");
    await screen.findByRole("listbox");
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("combobox")).toBeNull();
    unmount();

    renderSearch();
    openAndType("hal");
    await screen.findByRole("listbox");
    fireEvent.click(screen.getByRole("option"));
    expect(screen.queryByRole("combobox")).toBeNull();
  });

  it("ignores stale responses after a newer query or close", async () => {
    let resolveFirst: (value: Result) => void = () => {};
    let resolveSecond: (value: Result) => void = () => {};
    mocks.searchJump
      .mockImplementationOnce(
        () =>
          new Promise<Result>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<Result>((resolve) => {
            resolveSecond = resolve;
          }),
      );
    renderSearch();
    const input = openAndType("hal");
    fireEvent.change(input, { target: { value: "HAL-1" } });
    await act(async () => {
      resolveSecond({ status: "ok", data: { tickets: [ticket("HAL-1", "Newest")], spaces: [] } });
      await Promise.resolve();
    });
    expect(await screen.findByText("Newest")).toBeTruthy();
    await act(async () => {
      resolveFirst({ status: "ok", data: { tickets: [ticket("HAL-999", "Stale")], spaces: [] } });
      await Promise.resolve();
    });
    expect(screen.queryByText("Stale")).toBeNull();
    expect(screen.getByText("Newest")).toBeTruthy();
  });
});

type RemoteResult =
  | { status: "ok"; data: JumpSearchTicket[] }
  | { status: "error"; error: CommandError };

async function flush() {
  await act(async () => {
    await Promise.resolve();
  });
}

describe("JumpSearch remote results", () => {
  it("debounces remote search by 250 ms and replaces the magnifier with a spinner", async () => {
    vi.useFakeTimers();
    let resolveRemote: (value: RemoteResult) => void = () => {};
    mocks.searchJumpRemote.mockImplementation(
      () =>
        new Promise<RemoteResult>((resolve) => {
          resolveRemote = resolve;
        }),
    );
    renderSearch();
    const input = openAndType("hal");
    await flush();
    expect(mocks.searchJumpRemote).not.toHaveBeenCalled();
    await act(async () => {
      vi.advanceTimersByTime(249);
    });
    expect(mocks.searchJumpRemote).not.toHaveBeenCalled();
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(mocks.searchJumpRemote).toHaveBeenCalledWith("hal");
    expect(document.querySelector(".side-search .spin")).not.toBeNull();
    expect(document.querySelector(".side-search .ico")).toBeNull();
    expect(input.getAttribute("aria-busy")).toBe("true");
    await act(async () => {
      resolveRemote({ status: "ok", data: [ticket("HAL-2", "Remote ticket")] });
      await Promise.resolve();
    });
    expect(document.querySelector(".side-search .spin")).toBeNull();
    expect(document.querySelector(".side-search .ico")).not.toBeNull();
    expect(input.getAttribute("aria-busy")).toBeNull();
  });

  it("coalesces rapid typing into one remote search for the final query", async () => {
    vi.useFakeTimers();
    renderSearch();
    const input = openAndType("hal");
    await flush();
    fireEvent.change(input, { target: { value: "halden" } });
    await flush();
    await act(async () => {
      vi.advanceTimersByTime(249);
    });
    expect(mocks.searchJumpRemote).not.toHaveBeenCalled();
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(mocks.searchJumpRemote).toHaveBeenCalledTimes(1);
    expect(mocks.searchJumpRemote).toHaveBeenCalledWith("halden");
  });

  it("appends remote tickets without duplicating or moving the active row", async () => {
    vi.useFakeTimers();
    mocks.searchJump.mockReturnValue(
      ok({
        tickets: [ticket("HAL-1", "One"), ticket("HAL-2", "Two")],
        spaces: [space("HAL", "Halden Logistics")],
      }),
    );
    let resolveRemote: (value: RemoteResult) => void = () => {};
    mocks.searchJumpRemote.mockImplementation(
      () =>
        new Promise<RemoteResult>((resolve) => {
          resolveRemote = resolve;
        }),
    );
    const { onSelect } = renderSearch();
    const input = openAndType("hal");
    await flush();
    await flush();
    expect(screen.queryByRole("listbox")).not.toBeNull();
    // Move to the Space row, which remote tickets will sit above.
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input.getAttribute("aria-activedescendant")).toBe("jump-opt-2");
    await act(async () => {
      vi.advanceTimersByTime(250);
    });
    await act(async () => {
      resolveRemote({
        status: "ok",
        data: [
          ticket("HAL-2", "Duplicate remote row"),
          ticket("HAL-3", "Three"),
        ],
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    const rows = Array.from(document.querySelectorAll('[role="option"]'));
    expect(rows.map((row) => row.textContent)).toEqual([
      "HAL-1OneOpen",
      "HAL-2TwoOpen",
      "HAL-3ThreeOpen",
      "Halden Logistics",
    ]);
    const activeId = input.getAttribute("aria-activedescendant");
    expect(activeId).toBe("jump-opt-3");
    const active = document.getElementById(activeId ?? "");
    expect(active?.textContent).toBe("Halden Logistics");
    expect(active?.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith("space:HAL");
  });

  it("replaces the Open KEY row with the remote ticket and keeps it active", async () => {
    vi.useFakeTimers();
    mocks.searchJump.mockReturnValue(ok({ tickets: [], spaces: [] }));
    mocks.searchJumpRemote.mockResolvedValue({
      status: "ok",
      data: [ticket("HAL-999", "Found remotely")],
    });
    const { onSelect } = renderSearch();
    const input = openAndType("hal-999");
    await flush();
    await flush();
    expect(screen.queryByRole("listbox")).not.toBeNull();
    expect(screen.getByRole("option").textContent).toBe("Open HAL-999");
    const inputRef = input;
    await act(async () => {
      vi.advanceTimersByTime(250);
      await Promise.resolve();
    });
    await flush();
    const rows = Array.from(document.querySelectorAll('[role="option"]'));
    expect(rows.map((row) => row.textContent)).toEqual(["HAL-999Found remotelyOpen"]);
    expect(inputRef.getAttribute("aria-activedescendant")).toBe("jump-opt-0");
    fireEvent.keyDown(inputRef, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith("ticket:HAL-999");
  });

  it("ignores stale remote responses and keeps local results on remote errors", async () => {
    vi.useFakeTimers();
    mocks.searchJump.mockResolvedValue({
      status: "ok",
      data: { tickets: [ticket("HAL-1", "Local one")], spaces: [] },
    } satisfies Result);
    let resolveFirst: (value: RemoteResult) => void = () => {};
    let resolveSecond: (value: RemoteResult) => void = () => {};
    mocks.searchJumpRemote
      .mockImplementationOnce(
        () =>
          new Promise<RemoteResult>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<RemoteResult>((resolve) => {
            resolveSecond = resolve;
          }),
      );
    renderSearch();
    const input = openAndType("hal");
    await flush();
    await act(async () => {
      vi.advanceTimersByTime(250);
    });
    fireEvent.change(input, { target: { value: "weekly" } });
    await flush();
    await act(async () => {
      vi.advanceTimersByTime(250);
    });
    await act(async () => {
      resolveSecond({ status: "ok", data: [ticket("BRT-1", "Remote weekly")] });
      await Promise.resolve();
    });
    expect(screen.getByText("Remote weekly")).toBeTruthy();
    await act(async () => {
      resolveFirst({ status: "ok", data: [ticket("HAL-2", "Stale remote")] });
      await Promise.resolve();
    });
    expect(screen.queryByText("Stale remote")).toBeNull();
    expect(screen.getByText("Remote weekly")).toBeTruthy();
    expect(screen.getByText("Local one")).toBeTruthy();

    // A rejected remote call leaves local results and clears the spinner.
    vi.useRealTimers();
    mocks.searchJumpRemote.mockRejectedValue(new Error("offline"));
    fireEvent.change(input, { target: { value: "hal-1" } });
    await flush();
    await new Promise((resolve) => setTimeout(resolve, 320));
    expect(screen.getByText("Local one")).toBeTruthy();
    expect(document.querySelector(".side-search .spin")).toBeNull();
  });
});
