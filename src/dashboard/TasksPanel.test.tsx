import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { GoogleConnection, GoogleTask, GoogleTaskList, Panel } from "../bindings";

const mocks = vi.hoisted(() => ({
  googleConnection: vi.fn(),
  googleTaskLists: vi.fn(),
  googleTasks: vi.fn(),
  setTaskCompleted: vi.fn(),
  openExternal: vi.fn(),
  listenCache: vi.fn(),
}));

vi.mock("../bindings", () => ({
  commands: {
    googleConnection: mocks.googleConnection,
    googleTaskLists: mocks.googleTaskLists,
    googleTasks: mocks.googleTasks,
    setTaskCompleted: mocks.setTaskCompleted,
    openExternal: mocks.openExternal,
  },
  events: { cacheChanged: { listen: mocks.listenCache } },
}));

import { ToastHost } from "../shell/Toast";
import { TasksPanel, dueInfo } from "./TasksPanel";

const now = new Date(2026, 11, 18, 12, 0, 0).getTime();
const utcDue = (year: number, month: number, day: number) => Date.UTC(year, month - 1, day);

const connection: GoogleConnection = {
  lastSynced: now - 60_000,
  lastError: null,
  needsSignIn: false,
};

const lists: GoogleTaskList[] = [
  { id: "list-1", title: "My tasks" },
  { id: "list-2", title: "Work" },
];

function task(overrides: Partial<GoogleTask> & { id: string }): GoogleTask {
  return {
    listId: "list-1",
    title: `Task ${overrides.id}`,
    notes: null,
    due: null,
    completed: false,
    updated: now,
    webViewLink: `https://tasks.google.com/task/${overrides.id}`,
    ...overrides,
  };
}

const tasks: GoogleTask[] = [
  task({ id: "t1", title: "Send weekly report", notes: "A very long note ".repeat(20), due: utcDue(2026, 12, 18) }),
  task({ id: "t2", title: "Book train tickets", due: utcDue(2026, 12, 19) }),
  task({ id: "t3", title: "Renew domain", due: utcDue(2026, 12, 17) }),
  task({ id: "t4", title: "Plan next week", due: utcDue(2026, 12, 22) }),
  task({ id: "t5", title: "Read notes", notes: "Short note" }),
];

const workTasks: GoogleTask[] = [
  task({ id: "w1", listId: "list-2", title: "Prepare handover notes", due: utcDue(2026, 12, 18) }),
];

const panel: Panel = {
  id: "tasks",
  title: "Tasks",
  accent: "#1d6b57",
  width: "third",
  tall: false,
  kind: { type: "tasks", listId: null },
};

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function renderPanel(overrides?: Partial<Parameters<typeof TasksPanel>[0]>) {
  return render(
    <ToastHost>
      <TasksPanel panel={panel} onOpenItem={vi.fn()} onSavePanel={vi.fn()} {...overrides} />
    </ToastHost>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(Date, "now").mockReturnValue(now);
  mocks.listenCache.mockResolvedValue(() => {});
  mocks.googleConnection.mockResolvedValue({ status: "ok", data: connection });
  mocks.googleTaskLists.mockResolvedValue({ status: "ok", data: lists });
  mocks.googleTasks.mockImplementation((listId: string) =>
    Promise.resolve({ status: "ok", data: listId === "list-2" ? workTasks : tasks }),
  );
  mocks.setTaskCompleted.mockImplementation((listId: string, taskId: string, completed: boolean) => {
    const found = [...tasks, ...workTasks].find((item) => item.id === taskId);
    return Promise.resolve({
      status: "ok",
      data: { ...(found ?? task({ id: taskId })), listId, completed },
    });
  });
  mocks.openExternal.mockResolvedValue({ status: "ok", data: null });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("TasksPanel", () => {
  it("shows task lists in the picker, tasks, due labels and notes tooltips", async () => {
    const { container } = renderPanel();
    await waitFor(() => expect(screen.getByText("Send weekly report")).toBeTruthy());
    const picker = screen.getByLabelText("Task list") as HTMLSelectElement;
    expect(Array.from(picker.options).map((option) => option.textContent)).toEqual(["My tasks", "Work"]);
    expect(picker.value).toBe("list-1");

    const rowText = (title: string) => screen.getByText(title).closest<HTMLElement>(".tasks-row");
    expect(within(rowText("Send weekly report") as HTMLElement).getByText("Today")).toBeTruthy();
    expect(within(rowText("Book train tickets") as HTMLElement).getByText("Tomorrow")).toBeTruthy();
    const overdue = within(rowText("Renew domain") as HTMLElement).getByText("Thu 17 Dec");
    expect(overdue.className).toContain("overdue");
    expect(within(rowText("Plan next week") as HTMLElement).getByText("Tue 22 Dec")).toBeTruthy();
    expect(rowText("Read notes")?.querySelector(".tasks-due")?.textContent).toBe("");

    const notes = container.querySelector(".tasks-notes") as HTMLElement;
    expect(notes.textContent?.startsWith("A very long note")).toBe(true);
    expect(notes.getAttribute("title")).toContain("A very long note");

    fireEvent.click(screen.getByRole("button", { name: "Open Send weekly report in Google Tasks" }));
    expect(mocks.openExternal).toHaveBeenCalledWith("https://tasks.google.com/task/t1");
  });

  it("includes today and tomorrow and formats other dates", () => {
    const today = new Date(2026, 11, 18, 9, 0, 0);
    expect(dueInfo(utcDue(2026, 12, 18), today)).toEqual({ label: "Today", overdue: false });
    expect(dueInfo(utcDue(2026, 12, 19), today)).toEqual({ label: "Tomorrow", overdue: false });
    expect(dueInfo(utcDue(2026, 12, 17), today)).toEqual({ label: "Thu 17 Dec", overdue: true });
    expect(dueInfo(utcDue(2026, 12, 22), today)).toEqual({ label: "Tue 22 Dec", overdue: false });
  });

  it("ticks a task optimistically and sends one write", async () => {
    let resolveWrite: (value: { status: "ok"; data: GoogleTask }) => void = () => {};
    mocks.setTaskCompleted.mockReturnValue(
      new Promise((resolve) => {
        resolveWrite = resolve;
      }),
    );
    renderPanel();
    await waitFor(() => expect(screen.getByLabelText("Mark Send weekly report as done")).toBeTruthy());
    fireEvent.click(screen.getByLabelText("Mark Send weekly report as done"));
    expect(mocks.setTaskCompleted).toHaveBeenCalledWith("list-1", "t1", true);
    expect((screen.getByLabelText("Mark Send weekly report as not done") as HTMLInputElement).checked).toBe(true);
    await act(async () => {
      resolveWrite({ status: "ok", data: task({ id: "t1", title: "Send weekly report", completed: true }) });
      await Promise.resolve();
    });
    await flush();
    expect((screen.getByLabelText("Mark Send weekly report as not done") as HTMLInputElement).checked).toBe(true);
  });

  it("rolls back the tick and shows an error toast when the write fails", async () => {
    mocks.setTaskCompleted.mockRejectedValue({ kind: "network", message: "Can't reach Google" });
    const { container } = renderPanel();
    await waitFor(() => expect(screen.getByLabelText("Mark Book train tickets as done")).toBeTruthy());
    fireEvent.click(screen.getByLabelText("Mark Book train tickets as done"));
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("Couldn't mark the task as done"));
    expect((screen.getByLabelText("Mark Book train tickets as done") as HTMLInputElement).checked).toBe(false);
    expect(container.querySelector(".toast.on")).not.toBeNull();
  });

  it("switches lists from the header picker and saves the panel", async () => {
    const onSavePanel = vi.fn();
    renderPanel({ onSavePanel });
    await waitFor(() => expect(screen.getByText("Send weekly report")).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Task list"), { target: { value: "list-2" } });
    expect(onSavePanel).toHaveBeenCalledWith({
      ...panel,
      kind: { type: "tasks", listId: "list-2" },
    });
    await waitFor(() => expect(screen.getByText("Prepare handover notes")).toBeTruthy());
    expect(mocks.googleTasks).toHaveBeenLastCalledWith("list-2");
  });

  it("shows empty and not connected states, with a button to Settings Accounts", async () => {
    const onOpenItem = vi.fn();
    mocks.googleConnection.mockResolvedValue({ status: "ok", data: null });
    const { unmount } = renderPanel({ onOpenItem });
    expect(await screen.findByText("Not connected")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Connect Google Tasks" }));
    expect(onOpenItem).toHaveBeenCalledWith("settings:accounts");
    unmount();

    mocks.googleConnection.mockResolvedValue({ status: "ok", data: connection });
    mocks.googleTasks.mockResolvedValue({ status: "ok", data: [] });
    renderPanel();
    expect(await screen.findByText("Nothing here")).toBeTruthy();
  });

  it("shows Sign in again when the refresh token was revoked", async () => {
    const onOpenItem = vi.fn();
    mocks.googleConnection.mockResolvedValue({
      status: "ok",
      data: { lastSynced: now - 3_600_000, lastError: "Sign in again", needsSignIn: true },
    });
    renderPanel({ onOpenItem });
    expect(await screen.findByText("Sign in again")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open Settings" }));
    expect(onOpenItem).toHaveBeenCalledWith("settings:accounts");
  });

  it("shows an empty state when there are no task lists", async () => {
    mocks.googleTaskLists.mockResolvedValue({ status: "ok", data: [] });
    renderPanel();
    expect(await screen.findByText("No task lists")).toBeTruthy();
  });
});
