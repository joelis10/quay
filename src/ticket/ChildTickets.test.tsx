import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type {
  CacheChanged,
  IssueType,
  Priority,
  SpaceTicketRow,
  Status,
  UserRef,
} from "../bindings";

const mocks = vi.hoisted(() => ({
  ticketChildren: vi.fn(),
  listen: vi.fn(),
}));

vi.mock("../bindings", () => ({
  commands: { ticketChildren: mocks.ticketChildren },
  events: { cacheChanged: { listen: mocks.listen } },
}));

import { ChildTickets, forgetChildTickets } from "./ChildTickets";

const ME: UserRef = {
  accountId: "me",
  displayName: "Sam Okafor",
  kind: "atlassian",
  email: null,
  avatarUrl: null,
};
const PRIYA: UserRef = {
  accountId: "acc-priya",
  displayName: "Priya Nandakumar",
  kind: "atlassian",
  email: null,
  avatarUrl: null,
};

const OPEN: Status = { id: "1", name: "Open", category: "toDo" };
const IN_PROGRESS: Status = {
  id: "2",
  name: "In progress",
  category: "inProgress",
};
const RESOLVED: Status = { id: "3", name: "Resolved", category: "done" };
const CLOSED: Status = { id: "4", name: "Closed", category: "done" };

const HIGH: Priority = { id: "2", name: "High" };
const MEDIUM: Priority = { id: "3", name: "Medium" };

const EPIC: IssueType = { name: "Epic", hierarchyLevel: 1 };

function row(
  key: string,
  overrides: Partial<SpaceTicketRow> = {},
): SpaceTicketRow {
  const index = Number(key.split("-")[1] ?? 0);
  return {
    key,
    summary: `Child work ${key}`,
    status: OPEN,
    assignee: ME,
    priority: MEDIUM,
    issueType: "Service Request",
    reporter: null,
    created: 1_700_000_000_000,
    updated: 1_700_100_000_000 + index,
    ...overrides,
  };
}

const CHILDREN: SpaceTicketRow[] = [
  row("HAL-106", { status: IN_PROGRESS, assignee: ME, priority: HIGH }),
  row("HAL-107", { status: RESOLVED, assignee: PRIYA, priority: MEDIUM }),
  row("HAL-108", { status: OPEN, assignee: null, priority: null }),
  row("HAL-109", { status: CLOSED, assignee: PRIYA }),
];

function ok(
  rows: SpaceTicketRow[],
  total = rows.length,
  done = rows.filter((one) => one.status.category === "done").length,
) {
  return { status: "ok" as const, data: { rows, total, done } };
}

function need<T>(value: T | undefined | null, message = "expected a value"): T {
  if (value === undefined || value === null) throw new Error(message);
  return value;
}

let listener: ((event: { payload: CacheChanged }) => void) | null = null;
let unlisten: ReturnType<typeof vi.fn>;

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  forgetChildTickets();
  mocks.ticketChildren.mockReset();
  mocks.listen.mockReset();
  unlisten = vi.fn();
  listener = null;
  mocks.ticketChildren.mockResolvedValue(ok(CHILDREN));
  mocks.listen.mockImplementation(
    (callback: (event: { payload: CacheChanged }) => void) => {
      listener = callback;
      return Promise.resolve(unlisten);
    },
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ChildTickets", () => {
  it("does not fetch or render for normal issues, subtasks, missing types or an Epic name at level 0", async () => {
    for (const issueType of [
      undefined,
      null,
      { name: "Epic", hierarchyLevel: 0 },
      { name: "Sub-task", hierarchyLevel: -1 },
      { name: "Service Request", hierarchyLevel: 0 },
    ] as const) {
      const { container, unmount } = render(
        <ChildTickets
          ticketKey="HAL-105"
          issueType={issueType}
          fetchedAt={100}
        />,
      );
      await flush();
      expect(mocks.ticketChildren).not.toHaveBeenCalled();
      expect(container.textContent).toBe("");
      expect(screen.queryByText("Child tickets")).toBeNull();
      expect(mocks.listen).not.toHaveBeenCalled();
      unmount();
    }
  });

  it("fetches for any parent-level type, not only the name Epic", async () => {
    mocks.ticketChildren.mockResolvedValue(ok([row("THM-1")]));
    render(
      <ChildTickets
        ticketKey="THM-9"
        issueType={{ name: "Theme", hierarchyLevel: 2 }}
        fetchedAt={100}
      />,
    );
    // The heading also shows while loading, so wait for the row itself.
    expect(await screen.findByText("THM-1")).toBeTruthy();
    expect(mocks.ticketChildren).toHaveBeenCalledWith("THM-9");
  });

  it("shows nothing while loading, then the rows", async () => {
    let resolve!: (value: unknown) => void;
    mocks.ticketChildren.mockReturnValue(
      new Promise((done) => (resolve = done)),
    );
    const { container, unmount } = render(
      <ChildTickets ticketKey="HAL-105" issueType={EPIC} fetchedAt={100} />,
    );
    expect(mocks.ticketChildren).toHaveBeenCalledWith("HAL-105");
    expect(container.innerHTML).toBe("");

    await act(async () => {
      resolve(ok(CHILDREN));
    });
    expect(screen.getByRole("heading", { name: "Child tickets" })).toBeTruthy();
    expect(container.querySelectorAll(".ct-row")).toHaveLength(4);
    unmount();
  });

  it("never shows a section for a parent without children, before or after loading", async () => {
    let resolve!: (value: unknown) => void;
    mocks.ticketChildren.mockReturnValue(
      new Promise((done) => (resolve = done)),
    );
    const { container } = render(
      <ChildTickets ticketKey="HAL-200" issueType={EPIC} fetchedAt={100} />,
    );
    expect(container.innerHTML).toBe("");
    await act(async () => {
      resolve(ok([]));
    });
    expect(container.innerHTML).toBe("");
  });

  it("shows children seen before at once when the parent is opened again, then refreshes them", async () => {
    const first = render(
      <ChildTickets ticketKey="HAL-105" issueType={EPIC} fetchedAt={100} />,
    );
    await screen.findByText("2 of 4 done");
    first.unmount();

    let resolve!: (value: unknown) => void;
    mocks.ticketChildren.mockReturnValue(
      new Promise((done) => (resolve = done)),
    );
    const again = render(
      <ChildTickets ticketKey="HAL-105" issueType={EPIC} fetchedAt={100} />,
    );
    expect(again.container.querySelectorAll(".ct-row")).toHaveLength(4);
    await act(async () => {
      resolve(ok(CHILDREN.slice(0, 1)));
    });
    expect(again.container.querySelectorAll(".ct-row")).toHaveLength(1);
  });

  it("keeps children on screen when a later refresh fails", async () => {
    const { container } = render(
      <ChildTickets ticketKey="HAL-105" issueType={EPIC} fetchedAt={100} />,
    );
    await screen.findByText("2 of 4 done");
    mocks.ticketChildren.mockResolvedValue({
      status: "error",
      error: { kind: "network", message: "offline" },
    });
    await act(async () => {
      listener?.({ payload: { keys: ["HAL-105"] } as CacheChanged });
    });
    await flush();
    expect(container.querySelectorAll(".ct-row")).toHaveLength(4);
  });

  it("renders one full-width row per child with type, key, summary, status pill, assignee avatar and priority", async () => {
    render(
      <ChildTickets ticketKey="HAL-105" issueType={EPIC} fetchedAt={100} />,
    );
    expect(await screen.findByText("2 of 4 done")).toBeTruthy();

    const rows = screen.getAllByRole("button");
    expect(rows).toHaveLength(4);
    const first = need(rows[0]);
    expect(first.className).toBe("ct-row");
    expect(first.textContent).toContain("Service Request");
    expect(first.textContent).toContain("HAL-106");
    expect(first.textContent).toContain("Child work HAL-106");
    expect(first.textContent).toContain("In progress");
    expect(first.textContent).toContain("High");
    const pill = first.querySelector<HTMLElement>(".ct-pill");
    expect(pill?.textContent).toBe("In progress");
    expect(pill?.style.getPropertyValue("--sc")).toBe("#2e6fd1");
    expect(
      within(first).getByRole("img", { name: "Sam Okafor" }).textContent,
    ).toBe("SO");

    const third = need(rows[2]);
    expect(
      within(third).getByRole("img", { name: "Unassigned" }).className,
    ).toContain("empty");
    expect(third.textContent).toContain("None");
    const donePill = need(rows[1]).querySelector<HTMLElement>(".ct-pill");
    expect(donePill?.style.getPropertyValue("--sc")).toBe("#2f9a5c");
  });

  it("opens the child inside Quay on click and on Enter, and ignores other keys", async () => {
    const open = vi.fn();
    render(
      <ChildTickets
        ticketKey="HAL-105"
        issueType={EPIC}
        fetchedAt={100}
        onOpenTicket={open}
      />,
    );
    await screen.findByText("2 of 4 done");
    const rows = screen.getAllByRole("button");
    expect(rows).toHaveLength(4);

    fireEvent.click(need(rows[0]));
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenLastCalledWith("HAL-106");

    fireEvent.keyDown(need(rows[1]), { key: "ArrowDown" });
    expect(open).toHaveBeenCalledTimes(1);
    const enter = fireEvent.keyDown(need(rows[1]), { key: "Enter" });
    expect(enter).toBe(false);
    expect(open).toHaveBeenCalledTimes(2);
    expect(open).toHaveBeenLastCalledWith("HAL-107");
  });

  it("hides itself when the parent has no children", async () => {
    mocks.ticketChildren.mockResolvedValue(ok([], 0));
    const { container, unmount } = render(
      <ChildTickets ticketKey="HAL-105" issueType={EPIC} fetchedAt={100} />,
    );
    await flush();
    expect(mocks.ticketChildren).toHaveBeenCalledWith("HAL-105");
    expect(container.textContent).toBe("");
    unmount();
  });

  it("hides itself silently when the fetch errors or rejects", async () => {
    mocks.ticketChildren.mockResolvedValue({
      status: "error",
      error: { kind: "internal", message: "boom" },
    });
    const first = render(
      <ChildTickets ticketKey="HAL-105" issueType={EPIC} fetchedAt={100} />,
    );
    await flush();
    expect(first.container.textContent).toBe("");
    expect(screen.queryByRole("alert")).toBeNull();
    first.unmount();

    mocks.ticketChildren.mockRejectedValue(new Error("network down"));
    const second = render(
      <ChildTickets ticketKey="HAL-105" issueType={EPIC} fetchedAt={100} />,
    );
    await flush();
    expect(second.container.textContent).toBe("");
    expect(screen.queryByRole("alert")).toBeNull();
    second.unmount();
  });

  it("refetches when the ticket refresh time changes or cacheChanged names the ticket", async () => {
    const { rerender, unmount } = render(
      <ChildTickets ticketKey="HAL-105" issueType={EPIC} fetchedAt={100} />,
    );
    expect(await screen.findByText("2 of 4 done")).toBeTruthy();
    expect(mocks.ticketChildren).toHaveBeenCalledTimes(1);
    await waitForListen();

    rerender(
      <ChildTickets ticketKey="HAL-105" issueType={EPIC} fetchedAt={200} />,
    );
    expect(mocks.ticketChildren).toHaveBeenCalledTimes(2);

    await act(async () => {
      listener?.({
        payload: { keys: ["OTHER-1"], queries: [], spaces: false },
      });
    });
    expect(mocks.ticketChildren).toHaveBeenCalledTimes(2);
    await act(async () => {
      listener?.({
        payload: { keys: ["HAL-105"], queries: [], spaces: false },
      });
    });
    expect(mocks.ticketChildren).toHaveBeenCalledTimes(3);

    unmount();
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it("shows the capped count when the backend returned fewer rows than the total", async () => {
    mocks.ticketChildren.mockResolvedValue(
      ok([row("HAL-106"), row("HAL-107", { status: CLOSED })], 120, 47),
    );
    render(
      <ChildTickets ticketKey="HAL-105" issueType={EPIC} fetchedAt={100} />,
    );
    // Done is counted across all 120 children, not the 2 shown.
    expect(await screen.findByText("47 of 120 done")).toBeTruthy();
    expect(screen.getByText("Showing 2 of 120")).toBeTruthy();
  });
});

async function waitForListen() {
  await flush();
  expect(mocks.listen).toHaveBeenCalled();
}
