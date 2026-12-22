import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { CacheChanged, CommandError, Ticket, TicketTempo } from "../../bindings";

const mocks = vi.hoisted(() => ({
  ticketTempo: vi.fn(),
  logTime: vi.fn(),
  listen: vi.fn(),
}));

vi.mock("../../bindings", () => ({
  commands: { ticketTempo: mocks.ticketTempo, logTime: mocks.logTime },
  events: { cacheChanged: { listen: mocks.listen } },
}));

import { TempoLog } from "./TempoLog";

type Result<T> = { status: "ok"; data: T } | { status: "error"; error: CommandError };
type Listener = (event: { payload: CacheChanged }) => void;

function ok<T>(data: T): Result<T> {
  return { status: "ok", data };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeTicket(key = "HAL-482"): Ticket {
  const now = Date.now();
  return {
    issue: {
      id: `issue-${key.toLowerCase()}`,
      key,
      spaceKey: "HAL",
      summary: "Pallet scanner sync failing at Leeds depot",
      status: { id: "3", name: "Waiting for support", category: "inProgress" },
      priority: { id: "2", name: "High" },
      assignee: null,
      reporter: null,
      requestType: "Something's broken",
      labels: [],
      resolution: null,
      components: [],
      fixVersions: [],
      dueDate: null,
      requestParticipants: [],
      approvers: [],
      organizations: [],
      descriptionAdf: null,
      created: now - 86_400_000,
      updated: now - 3_600_000,
    },
    space: null,
    comments: [],
    changelog: [],
    attachments: [],
    isRequest: true,
    fetchedAt: now,
    customFields: [],
    url: "https://halden.atlassian.net/browse/HAL-482",
  };
}

function entry(id: string, started: number, durationSeconds: number, description: string) {
  return {
    tempoId: id,
    issueId: "issue-hal-482",
    issueKey: "HAL-482",
    issueSummary: description,
    started,
    durationSeconds,
    description,
  };
}

function tempoWith(entries: TicketTempo["entries"]): TicketTempo {
  return {
    connected: true,
    totalSeconds: entries.reduce((sum, item) => sum + item.durationSeconds, 0),
    entries,
  };
}

const TODAY_ENTRIES = [
  entry("t2", Date.UTC(2026, 11, 18, 13, 15), 3300, "Webhook retry backoff"),
  entry("t1", Date.UTC(2026, 11, 18, 9, 40), 4800, "Reproduced on LDS-04"),
];

async function settle(times = 5) {
  for (let i = 0; i < times; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

let listener: Listener | null = null;
let unlisten: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 18, 16, 10, 0));
  vi.clearAllMocks();
  listener = null;
  unlisten = vi.fn();
  mocks.listen.mockImplementation(async (fn: Listener) => {
    listener = fn;
    return unlisten;
  });
  mocks.ticketTempo.mockResolvedValue(ok(tempoWith(TODAY_ENTRIES)));
  mocks.logTime.mockImplementation(async (_key: string, input: { seconds: number; description: string }) =>
    ok(
      tempoWith([
        entry("t-new", Date.UTC(2026, 11, 18, 15, 10), input.seconds, input.description || "Working on issue HAL-482"),
        ...TODAY_ENTRIES,
      ]),
    ),
  );
});

afterEach(() => {
  vi.useRealTimers();
});

async function renderLog(props: { ticket?: Ticket; onConnect?: () => void } = {}) {
  const view = render(<TempoLog ticket={props.ticket ?? makeTicket()} onConnect={props.onConnect} />);
  await settle();
  return view;
}

describe("TempoLog", () => {
  it("shows only the heading with reserved space while the first load is pending", async () => {
    const pending = deferred<Result<TicketTempo>>();
    mocks.ticketTempo.mockReturnValue(pending.promise);
    const { container } = render(<TempoLog ticket={makeTicket()} />);
    expect(screen.getByRole("heading", { name: "Tempo" })).toBeTruthy();
    expect(container.querySelector(".tl-pending")).not.toBeNull();
    expect(container.querySelector(".tl-card .inp")).toBeNull();
    expect(container.querySelector(".tl-total")).toBeNull();
    expect(container.querySelector(".tl-list")).toBeNull();
    expect(screen.queryByRole("button", { name: /Log/ })).toBeNull();
    await act(async () => {
      pending.resolve(ok(tempoWith(TODAY_ENTRIES)));
      await pending.promise;
    });
    await settle();
    expect(container.querySelector(".tl-pending")).toBeNull();
    expect(screen.getByRole("button", { name: "Log 1h" })).toBeTruthy();
    expect(screen.getByTitle("Your time on this ticket").textContent).toBe("2h 15m logged");
    expect(mocks.logTime).not.toHaveBeenCalled();
  });

  it("lists entries newest first, caps at five and shows all in place", async () => {
    const seven = Array.from({ length: 7 }, (_, index) =>
      entry(
        `t${index}`,
        Date.UTC(2026, 11, 18, 15 - index, 0),
        (index + 1) * 600,
        `Entry ${index + 1}`,
      ),
    );
    mocks.ticketTempo.mockResolvedValue(ok(tempoWith(seven)));
    const { container } = await renderLog();
    expect(container.querySelectorAll(".tl-list li")).toHaveLength(5);
    expect(container.querySelector(".tl-when")?.textContent).toBe("Today 15:00");
    expect(container.querySelector(".tl-what")?.textContent).toBe("Entry 1");
    const showAll = screen.getByRole("button", { name: "Show all" });
    expect(showAll.className).toContain("linkbtn");
    fireEvent.click(showAll);
    expect(container.querySelectorAll(".tl-list li")).toHaveLength(7);
    fireEvent.click(screen.getByRole("button", { name: "Show less" }));
    expect(container.querySelectorAll(".tl-list li")).toHaveLength(5);
  });

  it("presses a chip only when the duration equals it and clicking sets the duration", async () => {
    const { container } = await renderLog();
    const chip = (name: string) =>
      screen.getByRole<HTMLButtonElement>("button", { name });
    expect(chip("1h").getAttribute("aria-pressed")).toBe("true");
    expect(chip("15m").getAttribute("aria-pressed")).toBe("false");
    const duration = screen.getByRole<HTMLInputElement>("textbox", { name: "Time spent" });
    expect(duration.value).toBe("1h");
    fireEvent.click(chip("15m"));
    expect(duration.value).toBe("15m");
    expect(chip("15m").getAttribute("aria-pressed")).toBe("true");
    expect(chip("1h").getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByRole("button", { name: "Log 15m" })).toBeTruthy();
    fireEvent.change(duration, { target: { value: "60m" } });
    expect(chip("1h").getAttribute("aria-pressed")).toBe("true");
    fireEvent.change(duration, { target: { value: "1h 05m" } });
    expect(chip("1h").getAttribute("aria-pressed")).toBe("false");
    expect(container.querySelector(".tl-until")?.textContent).toBe("until 16:10");
    expect(screen.getByRole("button", { name: "Log 1h 05m" })).toBeTruthy();
  });

  it("marks invalid durations and disables Log", async () => {
    await renderLog();
    const duration = screen.getByRole<HTMLInputElement>("textbox", { name: "Time spent" });
    for (const bad of ["", "abc", "0", "0h", "25h"]) {
      fireEvent.change(duration, { target: { value: bad } });
      expect(duration.getAttribute("aria-invalid")).toBe("true");
      const log = screen.getByRole<HTMLButtonElement>("button", { name: "Log" });
      expect(log.disabled).toBe(true);
      fireEvent.click(log);
      fireEvent.keyDown(screen.getByRole("textbox", { name: "Description" }), { key: "Enter" });
      expect(mocks.logTime).not.toHaveBeenCalled();
    }
    fireEvent.change(duration, { target: { value: "1,5h" } });
    expect(duration.getAttribute("aria-invalid")).toBeNull();
    const log = screen.getByRole<HTMLButtonElement>("button", { name: "Log 1h 30m" });
    expect(log.disabled).toBe(false);
  });

  it("defaults the start time to now minus the duration, follows duration changes, and stops after a manual edit", async () => {
    const { container } = await renderLog();
    const start = screen.getByLabelText<HTMLInputElement>("Start time");
    const duration = screen.getByRole<HTMLInputElement>("textbox", { name: "Time spent" });
    const until = () => container.querySelector(".tl-until")?.textContent;
    // 16:10 minus 1h, rounded down to five minutes.
    expect(start.value).toBe("15:10");
    expect(until()).toBe("until 16:10");

    fireEvent.change(duration, { target: { value: "1h 05m" } });
    expect(start.value).toBe("15:05");
    expect(until()).toBe("until 16:10");

    fireEvent.click(screen.getByRole("button", { name: "2h" }));
    expect(start.value).toBe("14:10");
    expect(until()).toBe("until 16:10");

    fireEvent.change(start, { target: { value: "14:20" } });
    expect(start.value).toBe("14:20");
    expect(until()).toBe("until 16:20");

    // After the user edits the time, changing the duration leaves the start alone.
    fireEvent.click(screen.getByRole("button", { name: "15m" }));
    expect(start.value).toBe("14:20");
    expect(until()).toBe("until 14:35");
    fireEvent.change(duration, { target: { value: "2h" } });
    expect(start.value).toBe("14:20");
    expect(until()).toBe("until 16:20");
  });

  it("clamps the default start time to 00:00 at the start of the day", async () => {
    vi.setSystemTime(new Date(2026, 11, 18, 0, 20, 0));
    const { container } = await renderLog();
    expect(screen.getByLabelText<HTMLInputElement>("Start time").value).toBe("00:00");
    expect(container.querySelector(".tl-until")?.textContent).toBe("until 01:00");
  });

  it("offers Today, Yesterday and the previous five local days", async () => {
    await renderLog();
    const select = screen.getByRole<HTMLSelectElement>("combobox", { name: "Day" });
    const labels = Array.from(select.options).map((option) => option.textContent);
    const values = Array.from(select.options).map((option) => option.value);
    expect(labels).toEqual([
      "Today",
      "Yesterday",
      "Wed 16 Dec",
      "Tue 15 Dec",
      "Mon 14 Dec",
      "Sun 13 Dec",
      "Sat 12 Dec",
    ]);
    expect(values[0]).toBe("2026-12-18");
    expect(values[6]).toBe("2026-12-12");
    expect(select.value).toBe("2026-12-18");
    fireEvent.change(select, { target: { value: "2026-12-17" } });
    expect(select.value).toBe("2026-12-17");
  });

  it("calls logTime once on click with the right input and never on mount", async () => {
    await renderLog();
    expect(mocks.logTime).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole("textbox", { name: "Time spent" }), {
      target: { value: "1h 05m" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Description" }), {
      target: { value: "Webhook retry backoff" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Log 1h 05m" }));
    expect(mocks.logTime).toHaveBeenCalledTimes(1);
    expect(mocks.logTime).toHaveBeenCalledWith("HAL-482", {
      date: "2026-12-18",
      startTime: "15:05",
      seconds: 3900,
      description: "Webhook retry backoff",
    });
    await settle();
  });

  it("logs on Enter in the description field only", async () => {
    await renderLog();
    const description = screen.getByRole("textbox", { name: "Description" });
    const duration = screen.getByRole("textbox", { name: "Time spent" });
    fireEvent.change(description, { target: { value: "Checked deploy" } });
    fireEvent.change(duration, { target: { value: "30m" } });
    fireEvent.keyDown(duration, { key: "Enter" });
    expect(mocks.logTime).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole("combobox", { name: "Day" }), {
      target: { value: "2026-12-17" },
    });
    fireEvent.keyDown(description, { key: "Enter" });
    expect(mocks.logTime).toHaveBeenCalledTimes(1);
    expect(mocks.logTime).toHaveBeenCalledWith("HAL-482", {
      date: "2026-12-17",
      startTime: "15:40",
      seconds: 1800,
      description: "Checked deploy",
    });
    await settle();
  });

  it("guards against double clicks while a log is in flight", async () => {
    const pending = deferred<Result<TicketTempo>>();
    mocks.logTime.mockReturnValue(pending.promise);
    const { container } = await renderLog();
    const log = screen.getByRole<HTMLButtonElement>("button", { name: "Log 1h" });
    fireEvent.click(log);
    fireEvent.click(log);
    fireEvent.click(log);
    expect(mocks.logTime).toHaveBeenCalledTimes(1);
    expect(log.disabled).toBe(true);
    expect(log.getAttribute("aria-busy")).toBe("true");
    expect(container.querySelector(".tl-log .spin")).not.toBeNull();
    expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Time spent" }).readOnly).toBe(true);
    expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Description" }).readOnly).toBe(true);
    await act(async () => {
      pending.resolve(ok(tempoWith(TODAY_ENTRIES)));
      await pending.promise;
    });
    await settle();
    expect(container.querySelector(".tl-log .spin")).toBeNull();
    expect(log.disabled).toBe(false);
  });

  it("clears the description and keeps the duration after success, showing the returned total and list", async () => {
    const returned = tempoWith([
      entry("t-new", Date.UTC(2026, 11, 18, 15, 10), 2700, "Checked deploy"),
      ...TODAY_ENTRIES,
    ]);
    mocks.logTime.mockResolvedValue(ok(returned));
    const { container } = await renderLog();
    const duration = screen.getByRole<HTMLInputElement>("textbox", { name: "Time spent" });
    const description = screen.getByRole<HTMLInputElement>("textbox", { name: "Description" });
    fireEvent.change(duration, { target: { value: "45m" } });
    fireEvent.change(description, { target: { value: "Checked deploy" } });
    fireEvent.click(screen.getByRole("button", { name: "Log 45m" }));
    await settle();
    expect(description.value).toBe("");
    expect(duration.value).toBe("45m");
    expect(screen.getByTitle("Your time on this ticket").textContent).toBe("3h logged");
    const items = container.querySelectorAll(".tl-list li");
    expect(items).toHaveLength(3);
    expect(items[0]?.querySelector(".tl-what")?.textContent).toBe("Checked deploy");
    expect(container.querySelector(".tag.warn")).toBeNull();
  });

  it("shows an inline error and clears nothing when the write fails", async () => {
    mocks.logTime.mockResolvedValue({
      status: "error",
      error: { kind: "invalid", message: "Tempo rejected the worklog" },
    });
    const { container } = await renderLog();
    fireEvent.change(screen.getByRole("textbox", { name: "Time spent" }), {
      target: { value: "45m" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Description" }), {
      target: { value: "Fail this one" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Log 45m" }));
    await settle();
    const alert = container.querySelector(".tag.warn");
    expect(alert?.textContent).toBe("Tempo rejected the worklog");
    expect(alert?.getAttribute("role")).toBe("alert");
    expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Description" }).value).toBe(
      "Fail this one",
    );
    expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Time spent" }).value).toBe("45m");
    expect(screen.getByTitle("Your time on this ticket").textContent).toBe("2h 15m logged");
    expect(container.querySelectorAll(".tl-list li")).toHaveLength(2);
  });

  it("shows Not connected with a Connect Tempo button, disabled without onConnect", async () => {
    mocks.ticketTempo.mockResolvedValue(ok({ connected: false, totalSeconds: 0, entries: [] }));
    const { container, rerender } = await renderLog();
    expect(screen.getByRole("heading", { name: "Tempo" })).toBeTruthy();
    expect(container.querySelector(".tl-note")?.textContent).toBe("Not connected");
    const button = screen.getByRole<HTMLButtonElement>("button", { name: "Connect Tempo" });
    expect(button.className).toBe("btn sm");
    expect(button.disabled).toBe(true);
    expect(container.querySelector(".tl-total")).toBeNull();
    expect(container.querySelector(".tl-card")).toBeNull();

    const onConnect = vi.fn();
    rerender(<TempoLog ticket={makeTicket()} onConnect={onConnect} />);
    const connectedButton = screen.getByRole<HTMLButtonElement>("button", { name: "Connect Tempo" });
    expect(connectedButton.disabled).toBe(false);
    fireEvent.click(connectedButton);
    expect(onConnect).toHaveBeenCalledTimes(1);
    expect(mocks.logTime).not.toHaveBeenCalled();
  });

  it("reloads on cacheChanged with worklogs true, on its own key, and ignores other tickets", async () => {
    const { container, unmount } = await renderLog();
    expect(mocks.ticketTempo).toHaveBeenCalledTimes(1);
    expect(mocks.ticketTempo).toHaveBeenCalledWith("HAL-482");
    expect(listener).not.toBeNull();

    const refreshed = tempoWith([
      entry("t3", Date.UTC(2026, 11, 18, 15, 0), 900, "Fresh entry"),
      ...TODAY_ENTRIES,
    ]);
    mocks.ticketTempo.mockResolvedValue(ok(refreshed));
    await act(async () => {
      listener?.({ payload: { keys: ["OTHER-1"], queries: [], spaces: false, worklogs: false } });
    });
    await settle();
    expect(mocks.ticketTempo).toHaveBeenCalledTimes(1);

    await act(async () => {
      listener?.({ payload: { keys: ["HAL-482"], queries: [], spaces: false, worklogs: false } });
    });
    await settle();
    expect(mocks.ticketTempo).toHaveBeenCalledTimes(2);
    expect(container.querySelector(".tl-what")?.textContent).toBe("Fresh entry");

    await act(async () => {
      listener?.({ payload: { keys: [], queries: [], spaces: false, worklogs: true } });
    });
    await settle();
    expect(mocks.ticketTempo).toHaveBeenCalledTimes(3);

    unmount();
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it("ignores a stale response that arrives after a newer load", async () => {
    const first = deferred<Result<TicketTempo>>();
    const second = deferred<Result<TicketTempo>>();
    mocks.ticketTempo.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const { container } = render(<TempoLog ticket={makeTicket()} />);
    await settle();
    expect(listener).not.toBeNull();
    await act(async () => {
      listener?.({ payload: { keys: [], queries: [], spaces: false, worklogs: true } });
    });
    await act(async () => {
      second.resolve(
        ok(
          tempoWith([
            entry("fresh", Date.UTC(2026, 11, 18, 14, 0), 600, "Fresh response"),
          ]),
        ),
      );
      await second.promise;
    });
    await settle();
    expect(container.querySelector(".tl-what")?.textContent).toBe("Fresh response");
    await act(async () => {
      first.resolve(
        ok(
          tempoWith([
            entry("stale", Date.UTC(2026, 11, 18, 9, 0), 3600, "Stale response"),
          ]),
        ),
      );
      await first.promise;
    });
    await settle();
    expect(container.querySelector(".tl-what")?.textContent).toBe("Fresh response");
    expect(container.querySelector(".tl-total")?.textContent).toBe("10m logged");
  });
});
