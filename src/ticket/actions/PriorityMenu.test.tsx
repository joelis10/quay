import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { CommandError, Priority, Ticket } from "../../bindings";
import {
  flushPromises,
  makeTicket,
  PRIORITY_HIGH,
  PRIORITY_LOW,
} from "./testFixtures";

const mocks = vi.hoisted(() => ({
  ticketTransitions: vi.fn(),
  ticketPriorities: vi.fn(),
  assignableUsers: vi.fn(),
  transitionTicket: vi.fn(),
  assignTicket: vi.fn(),
  setTicketPriority: vi.fn(),
  addComment: vi.fn(),
  openInJira: vi.fn(),
}));

vi.mock("../../bindings", () => ({ commands: mocks }));

import { PriorityMenu } from "./PriorityMenu";

type Result<T> = { status: "ok"; data: T } | { status: "error"; error: CommandError };

const PRIORITIES: Priority[] = [PRIORITY_HIGH, PRIORITY_LOW];
const TICKET = makeTicket({ key: "HAL-482", priority: PRIORITY_HIGH });
const FRESH = makeTicket({ key: "HAL-482", priority: PRIORITY_LOW });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.ticketPriorities.mockResolvedValue({
    status: "ok",
    data: PRIORITIES,
  } satisfies Result<Priority[]>);
  mocks.setTicketPriority.mockResolvedValue({ status: "ok", data: FRESH } satisfies Result<Ticket>);
});

describe("PriorityMenu", () => {
  it("renders Priority and the current value, or None muted, without loading or writing on mount", () => {
    const { rerender } = render(<PriorityMenu ticket={TICKET} onTicket={vi.fn()} />);
    const button = screen.getByRole<HTMLButtonElement>("button", { name: /Priority/ });
    expect(button.className).toBe("fbtn");
    expect(button.textContent).toContain("Priority");
    expect(button.textContent).toContain("High");
    rerender(<PriorityMenu ticket={makeTicket({ key: "HAL-1", priority: null })} onTicket={vi.fn()} />);
    const none = screen.getByRole<HTMLButtonElement>("button", { name: /Priority/ });
    const value = none.querySelector(".v");
    expect(value?.textContent).toBe("None");
    expect(value?.classList.contains("muted")).toBe(true);
    expect(mocks.ticketPriorities).not.toHaveBeenCalled();
    expect(mocks.setTicketPriority).not.toHaveBeenCalled();
  });

  it("loads priorities once on open and marks the current one with a check", async () => {
    const pending = deferred<Result<Priority[]>>();
    mocks.ticketPriorities.mockReturnValue(pending.promise);
    render(<PriorityMenu ticket={TICKET} onTicket={vi.fn()} />);
    const button = screen.getByRole<HTMLButtonElement>("button", { name: /Priority/ });
    fireEvent.click(button);
    expect(mocks.ticketPriorities).toHaveBeenCalledTimes(1);
    expect(mocks.ticketPriorities).toHaveBeenCalledWith("HAL-482");
    expect(button.disabled).toBe(true);
    expect(button.querySelector(".spin")).not.toBeNull();
    await act(async () => {
      pending.resolve({ status: "ok", data: PRIORITIES });
      await flushPromises();
    });
    expect(button.disabled).toBe(false);
    const high = screen.getByRole("menuitem", { name: "High" });
    const low = screen.getByRole("menuitem", { name: "Low" });
    expect(high.querySelector(".ta-check svg")).not.toBeNull();
    expect(low.querySelector(".ta-check")).toBeNull();
  });

  it("calls setTicketPriority only on pick with spinner and disabled state while pending", async () => {
    const write = deferred<Result<Ticket>>();
    mocks.setTicketPriority.mockReturnValue(write.promise);
    const onTicket = vi.fn();
    render(<PriorityMenu ticket={TICKET} onTicket={onTicket} />);
    const button = screen.getByRole<HTMLButtonElement>("button", { name: /Priority/ });
    fireEvent.click(button);
    const low = await screen.findByRole("menuitem", { name: "Low" });
    expect(mocks.setTicketPriority).not.toHaveBeenCalled();
    fireEvent.click(low);
    expect(mocks.setTicketPriority).toHaveBeenCalledTimes(1);
    expect(mocks.setTicketPriority).toHaveBeenCalledWith("HAL-482", "p-low");
    expect(button.disabled).toBe(true);
    expect(button.querySelector(".spin")).not.toBeNull();
    expect(screen.queryByRole("menu")).toBeNull();
    await act(async () => {
      write.resolve({ status: "ok", data: FRESH });
      await flushPromises();
    });
    expect(onTicket).toHaveBeenCalledWith(FRESH);
    expect(button.disabled).toBe(false);
  });

  it("shows a disabled message when priorities are empty", async () => {
    mocks.ticketPriorities.mockResolvedValue({ status: "ok", data: [] });
    render(<PriorityMenu ticket={TICKET} onTicket={vi.fn()} />);
    fireEvent.click(screen.getByRole<HTMLButtonElement>("button", { name: /Priority/ }));
    const item = await screen.findByRole("menuitem", { name: "Can't change priority" });
    expect((item as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows the backend error inline and leaves the ticket unchanged", async () => {
    mocks.setTicketPriority.mockResolvedValue({
      status: "error",
      error: { kind: "invalid", message: "Priority is not editable" },
    });
    const onTicket = vi.fn();
    render(<PriorityMenu ticket={TICKET} onTicket={onTicket} />);
    fireEvent.click(screen.getByRole<HTMLButtonElement>("button", { name: /Priority/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Low" }));
    const alert = await screen.findByRole("alert");
    expect(alert.className).toBe("tag warn");
    expect(alert.textContent).toBe("Priority is not editable");
    expect(onTicket).not.toHaveBeenCalled();
  });

  it("closes on Escape and returns focus, and closes on outside click", async () => {
    render(<PriorityMenu ticket={TICKET} onTicket={vi.fn()} />);
    const button = screen.getByRole<HTMLButtonElement>("button", { name: /Priority/ });
    fireEvent.click(button);
    const menu = await screen.findByRole("menu");
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "High" }));
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(button);
    fireEvent.click(button);
    await screen.findByRole("menu");
    fireEvent.click(document.body);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(mocks.ticketPriorities).toHaveBeenCalledTimes(2);
  });

  it("picks an item with arrow keys and Enter", async () => {
    render(<PriorityMenu ticket={TICKET} onTicket={vi.fn()} />);
    fireEvent.click(screen.getByRole<HTMLButtonElement>("button", { name: /Priority/ }));
    const menu = await screen.findByRole("menu");
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Low" }));
    fireEvent.keyDown(menu, { key: "Enter" });
    expect(mocks.setTicketPriority).toHaveBeenCalledWith("HAL-482", "p-low");
  });
});
