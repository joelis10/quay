import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { CachedTicket, TempoWeek, TicketTempo } from "../bindings";

const mocks = vi.hoisted(() => ({
  cachedTickets: vi.fn(),
  logTime: vi.fn(),
}));

vi.mock("../bindings", () => ({
  commands: {
    cachedTickets: mocks.cachedTickets,
    logTime: mocks.logTime,
  },
}));

import { LogTimeDialog } from "./LogTimeDialog";

const WEEK: TempoWeek = {
  days: [
    {
      date: "2026-12-14",
      loggedSeconds: 3600,
      targetSeconds: 27000,
      entries: [
        {
          tempoId: "t1",
          issueId: "issue-hal-1",
          issueKey: "HAL-1",
          issueSummary: "First",
          started: Date.UTC(2026, 11, 14, 9, 0),
          durationSeconds: 3600,
          description: "First",
        },
        {
          tempoId: "t2",
          issueId: "issue-hal-2",
          issueKey: "HAL-2",
          issueSummary: "Second",
          started: Date.UTC(2026, 11, 14, 12, 0),
          durationSeconds: 1800,
          description: "Second",
        },
      ],
    },
    {
      date: "2026-12-15",
      loggedSeconds: 0,
      targetSeconds: 27000,
      entries: [],
    },
  ],
  loggedSeconds: 3600,
  targetSeconds: 54000,
};

const CHOICES: CachedTicket[] = [
  {
    key: "HAL-479",
    summary: "Driver app route cache",
    spaceKey: "HAL",
    spaceColour: "#e4572e",
  },
  {
    key: "BRT-1039",
    summary: "Invoice PDF footer",
    spaceKey: "BRT",
    spaceColour: "#2e7dbd",
  },
];

const response: TicketTempo = {
  connected: true,
  totalSeconds: 1800,
  entries: [],
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.cachedTickets.mockResolvedValue({ status: "ok", data: CHOICES });
  mocks.logTime.mockResolvedValue({ status: "ok", data: response });
});

afterEach(() => {
  vi.restoreAllMocks();
});

function renderDialog(overrides: Partial<Parameters<typeof LogTimeDialog>[0]> = {}) {
  const onClose = vi.fn();
  const onLogged = vi.fn();
  const result = render(
    <LogTimeDialog
      initialDate="2026-12-14"
      week={WEEK}
      rounding={5}
      onClose={onClose}
      onLogged={onLogged}
      {...overrides}
    />,
  );
  return { ...result, onClose, onLogged };
}

describe("LogTimeDialog", () => {
  it("defaults to the selected day, end of the last entry, 1h and shows until", async () => {
    renderDialog();
    await waitFor(() => expect(mocks.cachedTickets).toHaveBeenCalledWith("", 8));
    expect((screen.getByLabelText("Day") as HTMLSelectElement).value).toBe("2026-12-14");
    expect((screen.getByLabelText("Start time") as HTMLInputElement).value).toBe("12:30");
    expect(screen.getByText("until 13:30")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Log 1h" })).toBeTruthy();
    expect(screen.getByText("Rounds to the nearest 5 minutes")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /HAL-479/ }).textContent,
    ).toContain("Driver app route cache");
  });

  it("searches cached tickets and lets the user pick one", async () => {
    renderDialog();
    const input = screen.getByLabelText("Ticket") as HTMLInputElement;
    await screen.findByRole("button", { name: /HAL-479/ });
    fireEvent.change(input, { target: { value: "invoice" } });
    await waitFor(() =>
      expect(mocks.cachedTickets).toHaveBeenLastCalledWith("invoice", 8),
    );
    mocks.cachedTickets.mockResolvedValue({
      status: "ok",
      data: [CHOICES[1]],
    });
    const choice = await screen.findByRole("button", { name: /BRT-1039/ });
    fireEvent.click(choice);
    expect(input.value).toBe("BRT-1039");
    expect(screen.queryByRole("button", { name: /BRT-1039/ })).toBeNull();
  });

  it("rounds the entered duration on blur and says so", async () => {
    renderDialog({ rounding: 15 });
    const input = screen.getByLabelText("Duration") as HTMLInputElement;
    expect(screen.getByText("Rounds to the nearest 15 minutes")).toBeTruthy();
    fireEvent.change(input, { target: { value: "20m" } });
    fireEvent.blur(input);
    expect(input.value).toBe("15m");
    expect(screen.getByText("Rounded to 15m")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Log 15m" })).toBeTruthy();
    expect(screen.getByText("until 12:45")).toBeTruthy();
  });

  it("changes the default start when the day changes until the user edits it", () => {
    renderDialog();
    const day = screen.getByLabelText("Day") as HTMLSelectElement;
    fireEvent.change(day, { target: { value: "2026-12-15" } });
    expect((screen.getByLabelText("Start time") as HTMLInputElement).value).toBe("09:00");
    fireEvent.change(screen.getByLabelText("Start time"), { target: { value: "10:15" } });
    fireEvent.change(day, { target: { value: "2026-12-14" } });
    expect((screen.getByLabelText("Start time") as HTMLInputElement).value).toBe("10:15");
  });

  it("uses the clicked slot start when given one", () => {
    renderDialog({ initialStartMinutes: 10 * 60 + 45 });
    expect((screen.getByLabelText("Start time") as HTMLInputElement).value).toBe("10:45");
    expect(screen.getByText("until 11:45")).toBeTruthy();
  });

  it("logs with the existing log_time command, shows a spinner and closes on success", async () => {
    let resolveLog: (value: { status: "ok"; data: TicketTempo }) => void = () => {};
    mocks.logTime.mockReturnValue(
      new Promise((resolve) => {
        resolveLog = resolve;
      }),
    );
    const { onLogged } = renderDialog({ rounding: 15 });
    await waitFor(() => expect(mocks.cachedTickets).toHaveBeenCalled());
    fireEvent.change(screen.getByLabelText("Ticket"), { target: { value: " hal-12 " } });
    fireEvent.click(screen.getByRole("button", { name: "30m" }));
    fireEvent.change(screen.getByLabelText("Description"), {
      target: { value: "Webhook retry backoff" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Log 30m" }));

    expect(mocks.logTime).toHaveBeenCalledWith("HAL-12", {
      date: "2026-12-14",
      startTime: "12:30",
      seconds: 1800,
      description: "Webhook retry backoff",
    });
    const button = screen.getByRole("button", { name: /Log 30m/ });
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect(button.querySelector(".spin")).not.toBeNull();
    expect(button.querySelector(".ico")).toBeNull();

    resolveLog({ status: "ok", data: response });
    await waitFor(() =>
      expect(onLogged).toHaveBeenCalledWith({
        key: "HAL-12",
        seconds: 1800,
        date: "2026-12-14",
      }),
    );
  });

  it("shows an error inline and stays open", async () => {
    mocks.logTime.mockResolvedValue({
      status: "error",
      error: { kind: "invalid", message: "Tempo rejected the worklog" },
    });
    renderDialog();
    fireEvent.change(screen.getByLabelText("Ticket"), { target: { value: "HAL-12" } });
    await waitFor(() =>
      expect((screen.getByRole("button", { name: "Log 1h" }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Log 1h" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("Tempo rejected the worklog");
  });

  it("submits on Enter and closes on Escape", async () => {
    const { onClose } = renderDialog();
    fireEvent.change(screen.getByLabelText("Ticket"), { target: { value: "HAL-12" } });
    fireEvent.change(screen.getByLabelText("Description"), { target: { value: "Enter test" } });
    fireEvent.submit(screen.getByRole("dialog").querySelector("form") as HTMLFormElement);
    await waitFor(() => expect(mocks.logTime).toHaveBeenCalledTimes(1));
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("disables the primary button without a ticket key", async () => {
    renderDialog();
    await waitFor(() =>
      expect((screen.getByRole("button", { name: "Log 1h" }) as HTMLButtonElement).disabled).toBe(
        true,
      ),
    );
  });
});
