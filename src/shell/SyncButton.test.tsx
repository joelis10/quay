import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { SyncStatus } from "../bindings";

const mocks = vi.hoisted(() => ({
  syncStatus: vi.fn(),
  syncNow: vi.fn(),
  listen: vi.fn(),
  unlisten: vi.fn(),
}));

vi.mock("../bindings", () => ({
  commands: { syncStatus: mocks.syncStatus, syncNow: mocks.syncNow },
  events: {
    syncStatus: { listen: mocks.listen },
    cacheChanged: { listen: vi.fn() },
  },
}));

import { SyncButton } from "./SyncButton";

afterEach(() => {
  vi.clearAllMocks();
});

beforeEach(() => {
  mocks.listen.mockResolvedValue(mocks.unlisten);
  mocks.syncNow.mockResolvedValue({ status: "ok", data: null });
});

function status(phase: SyncStatus["phase"], error: string | null = null): SyncStatus {
  return { phase, lastSuccess: 100, error };
}

describe("SyncButton", () => {
  it("shows refresh while idle and calls syncNow on click", async () => {
    mocks.syncStatus.mockResolvedValue({ status: "ok", data: status("idle") });
    const { container, unmount } = render(<SyncButton onReconnect={vi.fn()} />);
    await waitFor(() => expect(mocks.syncStatus).toHaveBeenCalledTimes(1));
    const button = screen.getByTitle("Sync now");
    expect(button.classList.contains("btn")).toBe(true);
    expect(button.classList.contains("ghost")).toBe(true);
    expect(button.classList.contains("icon")).toBe(true);
    expect(container.querySelector("svg.ico")).not.toBeNull();
    expect(container.querySelector(".spin")).toBeNull();
    fireEvent.click(button);
    expect(mocks.syncNow).toHaveBeenCalledTimes(1);
    unmount();
    await waitFor(() => expect(mocks.unlisten).toHaveBeenCalled());
  });

  it("shows a spinner while syncing", async () => {
    mocks.syncStatus.mockResolvedValue({ status: "ok", data: status("syncing") });
    const { container } = render(<SyncButton onReconnect={vi.fn()} />);
    const button = await screen.findByTitle("Syncing");
    expect(button.classList.contains("icon")).toBe(true);
    expect(container.querySelector(".spin")).not.toBeNull();
    expect(button.getAttribute("aria-busy")).toBe("true");
  });

  it("shows warn with the error text as title", async () => {
    mocks.syncStatus.mockResolvedValue({ status: "ok", data: status("error", "Jira is down") });
    const { container } = render(<SyncButton onReconnect={vi.fn()} />);
    const button = await screen.findByTitle("Jira is down");
    expect(button.classList.contains("btn")).toBe(true);
    expect(container.querySelector("svg.ico")).not.toBeNull();
    expect(container.querySelector(".spin")).toBeNull();
  });

  it("becomes Reconnect on authFailed", async () => {
    mocks.syncStatus.mockResolvedValue({ status: "ok", data: status("authFailed", "bad token") });
    const onReconnect = vi.fn();
    const { container } = render(<SyncButton onReconnect={onReconnect} />);
    const button = await screen.findByRole("button", { name: "Reconnect" });
    expect(button.className).toBe("btn sm");
    expect(container.querySelector(".spin")).toBeNull();
    fireEvent.click(button);
    expect(onReconnect).toHaveBeenCalledTimes(1);
  });

  it("follows live sync status events", async () => {
    let listener: ((event: { payload: SyncStatus }) => void) | null = null;
    mocks.listen.mockImplementation((cb: (event: { payload: SyncStatus }) => void) => {
      listener = cb;
      return Promise.resolve(mocks.unlisten);
    });
    mocks.syncStatus.mockResolvedValue({ status: "ok", data: status("idle") });
    render(<SyncButton onReconnect={vi.fn()} />);
    await screen.findByTitle("Sync now");
    await waitFor(() => expect(listener).not.toBeNull());
    act(() => listener?.({ payload: status("syncing") }));
    expect(await screen.findByTitle("Syncing")).toBeTruthy();
    act(() => listener?.({ payload: status("idle") }));
    expect(await screen.findByTitle("Sync now")).toBeTruthy();
  });
});
