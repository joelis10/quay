import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { CommandError, Status, Ticket, Transition } from "../../bindings";
import {
  flushPromises,
  makeTicket,
  STATUS_OPEN,
  STATUS_PROGRESS,
  STATUS_RESOLVED,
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

import { StatusMenu } from "./StatusMenu";

type Result<T> = { status: "ok"; data: T } | { status: "error"; error: CommandError };

const TICKET = makeTicket({ key: "HAL-482" });

const STATUS_CLOSED: Status = { id: "s-closed", name: "Closed", category: "done" };

const TRANSITIONS: Transition[] = [
  { id: "t-progress", name: "Start progress", to: STATUS_PROGRESS, hasScreen: false },
  { id: "t-resolve", name: "Resolved", to: STATUS_RESOLVED, hasScreen: false },
  { id: "t-close", name: "Close request", to: STATUS_CLOSED, hasScreen: true },
  { id: "t-open", name: "Reopen", to: STATUS_OPEN, hasScreen: false },
];

const FRESH = makeTicket({ key: "HAL-482", status: STATUS_PROGRESS });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.ticketTransitions.mockResolvedValue({ status: "ok", data: TRANSITIONS } satisfies Result<Transition[]>);
  mocks.transitionTicket.mockResolvedValue({ status: "ok", data: FRESH } satisfies Result<Ticket>);
  mocks.openInJira.mockResolvedValue({ status: "ok", data: null } satisfies Result<null>);
});

describe("StatusMenu", () => {
  it("renders the current status with a dot and chevron, and does not load or write on mount", () => {
    const onTicket = vi.fn();
    const { container } = render(<StatusMenu ticket={TICKET} onTicket={onTicket} />);
    const button = screen.getByRole<HTMLButtonElement>("button", { name: "Open" });
    expect(button.className).toBe("fbtn st");
    expect(button.getAttribute("aria-haspopup")).toBe("menu");
    expect(button.querySelector(".ta-st-dot")).toBeNull();
    expect(button.querySelector("svg.ico")).not.toBeNull();
    expect(container.querySelector(".spin")).toBeNull();
    expect(mocks.ticketTransitions).not.toHaveBeenCalled();
    expect(mocks.transitionTicket).not.toHaveBeenCalled();
    expect(mocks.openInJira).not.toHaveBeenCalled();
  });

  it("loads transitions once on open, with a spinner in the button while loading", async () => {
    const pending = deferred<Result<Transition[]>>();
    mocks.ticketTransitions.mockReturnValue(pending.promise);
    render(<StatusMenu ticket={TICKET} onTicket={vi.fn()} />);
    const button = screen.getByRole<HTMLButtonElement>("button", { name: "Open" });
    fireEvent.click(button);
    expect(mocks.ticketTransitions).toHaveBeenCalledTimes(1);
    expect(mocks.ticketTransitions).toHaveBeenCalledWith("HAL-482");
    expect(button.disabled).toBe(true);
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect(button.querySelector(".spin")).not.toBeNull();
    expect(screen.queryByRole("menu")).toBeNull();
    await act(async () => {
      pending.resolve({ status: "ok", data: TRANSITIONS });
      await flushPromises();
    });
    expect(button.disabled).toBe(false);
    expect(button.querySelector(".spin")).toBeNull();
    expect(screen.getByRole("menu")).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: /In progress/ })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: /Resolved/ })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: /Close request/ }).textContent).toContain(
      "Open in Jira",
    );
    expect(mocks.ticketTransitions).toHaveBeenCalledTimes(1);
  });

  it("tints options by status category, removes dots and marks the current status", async () => {
    render(<StatusMenu ticket={TICKET} onTicket={vi.fn()} />);
    fireEvent.click(screen.getByRole<HTMLButtonElement>("button", { name: "Open" }));
    await screen.findByRole("menu");
    const items = screen.getAllByRole("menuitem");
    expect(items).toHaveLength(4);
    for (const item of items) {
      expect(item.querySelector(".ta-dot")).toBeNull();
      expect(item.className).toContain("ta-opt");
      expect(item.className).toMatch(/ta-cat-(todo|inprogress|done)/);
      expect(item.getAttribute("style")).toContain("--sc");
    }
    const progress = screen.getByRole("menuitem", { name: /In progress/ });
    expect(progress.className).toContain("ta-cat-inprogress");
    expect(progress.getAttribute("style")).toContain("#2e6fd1");
    expect(progress.getAttribute("aria-current")).toBeNull();
    expect(progress.querySelector(".ta-check")).toBeNull();
    const resolved = screen.getByRole("menuitem", { name: /Resolved/ });
    expect(resolved.className).toContain("ta-cat-done");
    expect(resolved.getAttribute("style")).toContain("#2f9a5c");
    const open = screen.getByRole("menuitem", { name: /^Open/ });
    expect(open.className).toContain("ta-cat-todo");
    expect(open.getAttribute("style")).toContain("#d39012");
    expect(open.getAttribute("aria-current")).toBe("true");
    expect(open.querySelector(".ta-check svg")).not.toBeNull();
  });

  it("shows the transition name muted only when it differs from the target status", async () => {
    render(<StatusMenu ticket={TICKET} onTicket={vi.fn()} />);
    fireEvent.click(screen.getByRole<HTMLButtonElement>("button", { name: "Open" }));
    await screen.findByRole("menu");
    const progressItem = screen.getByRole("menuitem", { name: /In progress/ });
    expect(within(progressItem).getByText("Start progress").tagName).toBe("SMALL");
    const resolvedItem = screen.getByRole("menuitem", { name: /Resolved/ });
    expect(resolvedItem.querySelector("small")).toBeNull();
  });

  it("calls transitionTicket only on pick, shows the spinner while writing and passes the fresh ticket", async () => {
    const write = deferred<Result<Ticket>>();
    mocks.transitionTicket.mockReturnValue(write.promise);
    const onTicket = vi.fn();
    render(<StatusMenu ticket={TICKET} onTicket={onTicket} />);
    const button = screen.getByRole<HTMLButtonElement>("button", { name: "Open" });
    fireEvent.click(button);
    const item = await screen.findByRole("menuitem", { name: /In progress/ });
    expect(mocks.transitionTicket).not.toHaveBeenCalled();
    fireEvent.click(item);
    expect(mocks.transitionTicket).toHaveBeenCalledTimes(1);
    expect(mocks.transitionTicket).toHaveBeenCalledWith("HAL-482", "t-progress");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(button.disabled).toBe(true);
    expect(button.querySelector(".spin")).not.toBeNull();
    await act(async () => {
      write.resolve({ status: "ok", data: FRESH });
      await flushPromises();
    });
    expect(onTicket).toHaveBeenCalledTimes(1);
    expect(onTicket).toHaveBeenCalledWith(FRESH);
    expect(button.disabled).toBe(false);
    expect(button.querySelector(".spin")).toBeNull();
  });

  it("opens Jira instead of transitioning when hasScreen is true", async () => {
    const onTicket = vi.fn();
    render(<StatusMenu ticket={TICKET} onTicket={onTicket} />);
    fireEvent.click(screen.getByRole<HTMLButtonElement>("button", { name: "Open" }));
    const item = await screen.findByRole("menuitem", { name: /Close request/ });
    fireEvent.click(item);
    await waitFor(() => expect(mocks.openInJira).toHaveBeenCalledWith("HAL-482"));
    expect(mocks.transitionTicket).not.toHaveBeenCalled();
    expect(onTicket).not.toHaveBeenCalled();
  });

  it("shows the backend error inline and leaves the ticket unchanged", async () => {
    mocks.transitionTicket.mockResolvedValue({
      status: "error",
      error: { kind: "invalid", message: "Field Resolution is required" },
    });
    const onTicket = vi.fn();
    render(<StatusMenu ticket={TICKET} onTicket={onTicket} />);
    fireEvent.click(screen.getByRole<HTMLButtonElement>("button", { name: "Open" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /In progress/ }));
    const alert = await screen.findByRole("alert");
    expect(alert.className).toBe("tag warn");
    expect(alert.textContent).toBe("Field Resolution is required");
    expect(onTicket).not.toHaveBeenCalled();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Open" }).disabled).toBe(false);
  });

  it("handles rejected writes as inline errors too", async () => {
    mocks.transitionTicket.mockRejectedValue({
      kind: "network",
      message: "Can't reach Jira",
    });
    const onTicket = vi.fn();
    render(<StatusMenu ticket={TICKET} onTicket={onTicket} />);
    fireEvent.click(screen.getByRole<HTMLButtonElement>("button", { name: "Open" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /In progress/ }));
    expect((await screen.findByRole("alert")).textContent).toBe("Can't reach Jira");
    expect(onTicket).not.toHaveBeenCalled();
  });

  it("shows a disabled No transitions item when the list is empty", async () => {
    mocks.ticketTransitions.mockResolvedValue({ status: "ok", data: [] });
    render(<StatusMenu ticket={TICKET} onTicket={vi.fn()} />);
    fireEvent.click(screen.getByRole<HTMLButtonElement>("button", { name: "Open" }));
    const item = await screen.findByRole("menuitem", { name: "No transitions" });
    expect((item as HTMLButtonElement).disabled).toBe(true);
  });

  it("closes on Escape, restores focus to the trigger, and closes on outside click", async () => {
    render(<StatusMenu ticket={TICKET} onTicket={vi.fn()} />);
    const button = screen.getByRole<HTMLButtonElement>("button", { name: "Open" });
    fireEvent.click(button);
    const menu = await screen.findByRole("menu");
    // Listed by status name, so Closed comes first.
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: /Close request/ }));
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(button);

    fireEvent.click(button);
    await screen.findByRole("menu");
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(mocks.ticketTransitions).toHaveBeenCalledTimes(2);
  });

  it("moves with arrow keys and picks with Enter", async () => {
    const onTicket = vi.fn();
    render(<StatusMenu ticket={TICKET} onTicket={onTicket} />);
    fireEvent.click(screen.getByRole<HTMLButtonElement>("button", { name: "Open" }));
    const menu = await screen.findByRole("menu");
    // Alphabetical by the status each one moves to: Closed, In progress, Open, Resolved.
    const first = screen.getByRole("menuitem", { name: /Close request/ });
    const second = screen.getByRole("menuitem", { name: /In progress/ });
    const third = screen.getByRole("menuitem", { name: /Reopen/ });
    const fourth = screen.getByRole("menuitem", { name: /Resolved/ });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(second);
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(third);
    fireEvent.keyDown(menu, { key: "ArrowUp" });
    expect(document.activeElement).toBe(second);
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(third);
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(fourth);
    fireEvent.keyDown(menu, { key: "Enter" });
    await waitFor(() => expect(mocks.transitionTicket).toHaveBeenCalledWith("HAL-482", "t-resolve"));
  });

  it("shows an inline error when loading transitions fails", async () => {
    mocks.ticketTransitions.mockResolvedValue({
      status: "error",
      error: { kind: "network", message: "Can't reach Jira" },
    });
    render(<StatusMenu ticket={TICKET} onTicket={vi.fn()} />);
    fireEvent.click(screen.getByRole<HTMLButtonElement>("button", { name: "Open" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Can't reach Jira");
    expect(screen.queryByRole("menu")).toBeNull();
  });
});
