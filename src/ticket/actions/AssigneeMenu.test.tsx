import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { CommandError, Ticket, UserRef } from "../../bindings";
import {
  AISHA,
  deferred,
  flushPromises,
  makeTicket,
  ME,
  ME_ID,
  PRIYA,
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

import { AssigneeMenu } from "./AssigneeMenu";

type Result<T> = { status: "ok"; data: T } | { status: "error"; error: CommandError };

const TICKET = makeTicket({ key: "HAL-482", assignee: PRIYA });
const FRESH = makeTicket({ key: "HAL-482", assignee: ME });

async function advance(ms: number) {
  await act(async () => {
    vi.advanceTimersByTime(ms);
    await flushPromises();
  });
}

async function resolveDeferred<T>(value: T, resolve: (value: T) => void) {
  await act(async () => {
    resolve(value);
    await flushPromises();
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  mocks.assignableUsers.mockResolvedValue({
    status: "ok",
    data: [PRIYA, AISHA],
  } satisfies Result<UserRef[]>);
  mocks.assignTicket.mockResolvedValue({ status: "ok", data: FRESH } satisfies Result<Ticket>);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("AssigneeMenu", () => {
  it("renders the label, initials avatar and You, name or Unassigned without loading or writing on mount", () => {
    const { rerender } = render(
      <AssigneeMenu ticket={TICKET} onTicket={vi.fn()} me={ME_ID} />,
    );
    let button = screen.getByRole<HTMLButtonElement>("button", { name: /Assignee/ });
    expect(button.className).toBe("fbtn");
    expect(button.textContent).toContain("Assignee");
    expect(button.textContent).toContain("Priya Nandakumar");
    expect(button.querySelector(".av")?.textContent).toBe("PN");

    rerender(
      <AssigneeMenu
        ticket={makeTicket({ key: "HAL-482", assignee: ME })}
        onTicket={vi.fn()}
        me={ME_ID}
      />,
    );
    button = screen.getByRole<HTMLButtonElement>("button", { name: /Assignee/ });
    expect(button.textContent).toContain("You");
    expect(button.querySelector(".av.me")?.textContent).toBe("ME");

    rerender(
      <AssigneeMenu
        ticket={makeTicket({ key: "HAL-482", assignee: null })}
        onTicket={vi.fn()}
        me={ME_ID}
      />,
    );
    button = screen.getByRole<HTMLButtonElement>("button", { name: /Assignee/ });
    expect(button.textContent).toContain("Unassigned");
    expect(button.querySelector(".av.empty")).not.toBeNull();
    expect(mocks.assignableUsers).not.toHaveBeenCalled();
    expect(mocks.assignTicket).not.toHaveBeenCalled();
  });

  it("opens with a focused search field, quick actions and debounced results", async () => {
    render(<AssigneeMenu ticket={TICKET} onTicket={vi.fn()} me={ME_ID} />);
    const button = screen.getByRole<HTMLButtonElement>("button", { name: /Assignee/ });
    fireEvent.click(button);
    expect(screen.getByRole("menu")).toBeTruthy();
    const input = screen.getByRole("textbox", { name: "Search people" });
    expect(input.className).toContain("inp");
    expect(document.activeElement).toBe(input);
    expect(input.getAttribute("autocorrect")).toBe("off");
    expect(input.getAttribute("autocapitalize")).toBe("off");
    expect(input.getAttribute("spellcheck")).toBe("false");
    expect(screen.getByRole("menuitem", { name: "Assign to me" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Unassigned" })).toBeTruthy();
    expect(button.disabled).toBe(true);
    expect(button.querySelector(".spin")).not.toBeNull();
    expect(mocks.assignableUsers).not.toHaveBeenCalled();

    await advance(249);
    expect(mocks.assignableUsers).not.toHaveBeenCalled();
    await advance(1);
    expect(mocks.assignableUsers).toHaveBeenCalledTimes(1);
    expect(mocks.assignableUsers).toHaveBeenCalledWith("HAL-482", "");
    expect(screen.getByRole("menuitem", { name: "Priya Nandakumar" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Aisha Khan" })).toBeTruthy();
    expect(button.disabled).toBe(false);
  });

  it("hides Assign to me when already me and Unassigned when already unassigned", () => {
    const { rerender } = render(
      <AssigneeMenu
        ticket={makeTicket({ key: "HAL-482", assignee: ME })}
        onTicket={vi.fn()}
        me={ME_ID}
      />,
    );
    fireEvent.click(screen.getByRole<HTMLButtonElement>("button", { name: /Assignee/ }));
    expect(screen.queryByRole("menuitem", { name: "Assign to me" })).toBeNull();
    expect(screen.getByRole("menuitem", { name: "Unassigned" })).toBeTruthy();

    rerender(
      <AssigneeMenu
        ticket={makeTicket({ key: "HAL-482", assignee: null })}
        onTicket={vi.fn()}
        me={ME_ID}
      />,
    );
    expect(screen.queryByRole("menuitem", { name: "Unassigned" })).toBeNull();
    expect(screen.getByRole("menuitem", { name: "Assign to me" })).toBeTruthy();
  });

  it("picks Assign to me, Unassigned and a searched user with the right arguments", async () => {
    const onTicket = vi.fn();
    const { rerender } = render(
      <AssigneeMenu ticket={TICKET} onTicket={onTicket} me={ME_ID} />,
    );
    fireEvent.click(screen.getByRole<HTMLButtonElement>("button", { name: /Assignee/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Assign to me" }));
    expect(mocks.assignTicket).toHaveBeenCalledWith("HAL-482", ME_ID);
    expect(mocks.assignTicket).toHaveBeenCalledTimes(1);
    await act(async () => {
      await flushPromises();
    });
    expect(onTicket).toHaveBeenCalledWith(FRESH);

    rerender(
      <AssigneeMenu ticket={makeTicket({ key: "HAL-483", assignee: PRIYA })} onTicket={onTicket} me={ME_ID} />,
    );
    fireEvent.click(screen.getByRole<HTMLButtonElement>("button", { name: /Assignee/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Unassigned" }));
    expect(mocks.assignTicket).toHaveBeenLastCalledWith("HAL-483", null);
    await act(async () => {
      await flushPromises();
    });

    rerender(
      <AssigneeMenu ticket={makeTicket({ key: "HAL-484", assignee: PRIYA })} onTicket={onTicket} me={ME_ID} />,
    );
    fireEvent.click(screen.getByRole<HTMLButtonElement>("button", { name: /Assignee/ }));
    await advance(250);
    fireEvent.click(screen.getByRole("menuitem", { name: "Aisha Khan" }));
    expect(mocks.assignTicket).toHaveBeenLastCalledWith("HAL-484", "acct-aisha");
  });

  it("shows a spinner and disables the button while the write is pending", async () => {
    const write = deferred<Result<Ticket>>();
    mocks.assignTicket.mockReturnValue(write.promise);
    const onTicket = vi.fn();
    render(<AssigneeMenu ticket={TICKET} onTicket={onTicket} me={ME_ID} />);
    const button = screen.getByRole<HTMLButtonElement>("button", { name: /Assignee/ });
    fireEvent.click(button);
    await advance(250);
    expect(button.disabled).toBe(false);
    fireEvent.click(screen.getByRole("menuitem", { name: "Unassigned" }));
    expect(mocks.assignTicket).toHaveBeenCalledWith("HAL-482", null);
    expect(button.disabled).toBe(true);
    expect(button.querySelector(".spin")).not.toBeNull();
    await resolveDeferred({ status: "ok", data: FRESH } satisfies Result<Ticket>, (value) =>
      write.resolve(value),
    );
    expect(onTicket).toHaveBeenCalledWith(FRESH);
    expect(button.disabled).toBe(false);
  });

  it("shows write errors inline and leaves the ticket unchanged", async () => {
    mocks.assignTicket.mockResolvedValue({
      status: "error",
      error: { kind: "invalid", message: "That user can't be assigned" },
    });
    const onTicket = vi.fn();
    render(<AssigneeMenu ticket={TICKET} onTicket={onTicket} me={ME_ID} />);
    fireEvent.click(screen.getByRole<HTMLButtonElement>("button", { name: /Assignee/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Assign to me" }));
    await act(async () => {
      await flushPromises();
    });
    const alert = screen.getByRole("alert");
    expect(alert.className).toBe("tag warn");
    expect(alert.textContent).toBe("That user can't be assigned");
    expect(onTicket).not.toHaveBeenCalled();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: /Assignee/ }).textContent).toContain("Priya Nandakumar");
  });

  it("debounces typing for 250 ms", async () => {
    render(<AssigneeMenu ticket={TICKET} onTicket={vi.fn()} me={ME_ID} />);
    fireEvent.click(screen.getByRole<HTMLButtonElement>("button", { name: /Assignee/ }));
    await advance(250);
    expect(mocks.assignableUsers).toHaveBeenCalledTimes(1);
    const input = screen.getByRole("textbox", { name: "Search people" });
    fireEvent.change(input, { target: { value: "pri" } });
    await advance(100);
    fireEvent.change(input, { target: { value: "priya" } });
    await advance(100);
    expect(mocks.assignableUsers).toHaveBeenCalledTimes(1);
    await advance(150);
    expect(mocks.assignableUsers).toHaveBeenCalledTimes(2);
    expect(mocks.assignableUsers).toHaveBeenLastCalledWith("HAL-482", "priya");
  });

  it("ignores stale search responses", async () => {
    const calls: { query: string; d: ReturnType<typeof deferred<Result<UserRef[]>>> }[] = [];
    mocks.assignableUsers.mockImplementation((_key: string, query: string) => {
      const d = deferred<Result<UserRef[]>>();
      calls.push({ query, d });
      return d.promise;
    });
    render(<AssigneeMenu ticket={TICKET} onTicket={vi.fn()} me={ME_ID} />);
    fireEvent.click(screen.getByRole<HTMLButtonElement>("button", { name: /Assignee/ }));
    const input = screen.getByRole("textbox", { name: "Search people" });
    fireEvent.change(input, { target: { value: "a" } });
    await advance(250);
    fireEvent.change(input, { target: { value: "b" } });
    await advance(250);
    expect(calls.map((call) => call.query)).toEqual(["a", "b"]);
    const firstCall = calls[0];
    const secondCall = calls[1];
    if (!firstCall || !secondCall) throw new Error("missing search calls");

    await resolveDeferred(
      { status: "ok", data: [PRIYA] } satisfies Result<UserRef[]>,
      secondCall.d.resolve,
    );
    expect(screen.getByRole("menuitem", { name: "Priya Nandakumar" })).toBeTruthy();
    await resolveDeferred(
      { status: "ok", data: [AISHA] } satisfies Result<UserRef[]>,
      firstCall.d.resolve,
    );
    expect(screen.getByRole("menuitem", { name: "Priya Nandakumar" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Aisha Khan" })).toBeNull();
  });

  it("clears the debounce timer on close and unmount", async () => {
    const { unmount } = render(<AssigneeMenu ticket={TICKET} onTicket={vi.fn()} me={ME_ID} />);
    const button = screen.getByRole<HTMLButtonElement>("button", { name: /Assignee/ });
    fireEvent.click(button);
    await advance(250);
    expect(mocks.assignableUsers).toHaveBeenCalledTimes(1);
    const input = screen.getByRole("textbox", { name: "Search people" });
    fireEvent.change(input, { target: { value: "x" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(button);
    await advance(300);
    expect(mocks.assignableUsers).toHaveBeenCalledTimes(1);

    fireEvent.click(button);
    await advance(250);
    expect(mocks.assignableUsers).toHaveBeenCalledTimes(2);
    const reopened = screen.getByRole("textbox", { name: "Search people" });
    fireEvent.change(reopened, { target: { value: "y" } });
    unmount();
    await advance(300);
    expect(mocks.assignableUsers).toHaveBeenCalledTimes(2);
  });

  it("moves from the search box into the list with arrows, picks with Enter and closes on outside click", async () => {
    render(<AssigneeMenu ticket={TICKET} onTicket={vi.fn()} me={ME_ID} />);
    const button = screen.getByRole<HTMLButtonElement>("button", { name: /Assignee/ });
    fireEvent.click(button);
    await advance(250);
    const input = screen.getByRole("textbox", { name: "Search people" });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    const first = screen.getByRole("menuitem", { name: "Assign to me" });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: "ArrowDown" });
    const second = screen.getByRole("menuitem", { name: "Unassigned" });
    expect(document.activeElement).toBe(second);
    fireEvent.keyDown(second, { key: "Enter" });
    expect(mocks.assignTicket).toHaveBeenCalledWith("HAL-482", null);
    await act(async () => {
      await flushPromises();
    });

    fireEvent.click(button);
    await advance(250);
    const menu = screen.getByRole("menu");
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(button);

    fireEvent.click(button);
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("menu")).toBeNull();
  });
});
