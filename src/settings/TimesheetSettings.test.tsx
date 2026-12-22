import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  tempoDailyTarget: vi.fn(),
  setTempoDailyTarget: vi.fn(),
  uiState: vi.fn(),
  setUiState: vi.fn(),
  uiStore: new Map<string, unknown>(),
}));

vi.mock("../bindings", () => ({
  TEMPO_DAILY_TARGET_DEFAULT: 27000,
  commands: {
    tempoDailyTarget: mocks.tempoDailyTarget,
    setTempoDailyTarget: mocks.setTempoDailyTarget,
    uiState: mocks.uiState,
    setUiState: mocks.setUiState,
  },
  events: {},
}));

import { resetUiStateStoreForTests } from "../data/hooks";
import { TimesheetSettings } from "./TimesheetSettings";

beforeEach(() => {
  vi.clearAllMocks();
  resetUiStateStoreForTests();
  mocks.uiStore.clear();
  mocks.tempoDailyTarget.mockResolvedValue({ status: "ok", data: 27000 });
  mocks.setTempoDailyTarget.mockResolvedValue({ status: "ok", data: null });
  mocks.uiState.mockImplementation((key: string) =>
    Promise.resolve({
      status: "ok",
      data: mocks.uiStore.has(key) ? JSON.stringify(mocks.uiStore.get(key)) : null,
    }),
  );
  mocks.setUiState.mockImplementation((key: string, value: string) => {
    mocks.uiStore.set(key, JSON.parse(value) as unknown);
    return Promise.resolve({ status: "ok", data: null });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("TimesheetSettings", () => {
  it("loads and saves the daily target on blur and Enter", async () => {
    render(<TimesheetSettings />);
    const input = (await screen.findByLabelText("Daily target")) as HTMLInputElement;
    await waitFor(() => expect(input.value).toBe("7.5"));
    expect(input.type).toBe("number");
    expect(input.min).toBe("0");
    expect(input.max).toBe("24");
    expect(input.step).toBe("0.25");

    fireEvent.change(input, { target: { value: "8" } });
    fireEvent.blur(input);
    await waitFor(() => expect(mocks.setTempoDailyTarget).toHaveBeenCalledWith(28800));
    expect(input.value).toBe("8");

    fireEvent.change(input, { target: { value: "6.5" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(mocks.setTempoDailyTarget).toHaveBeenCalledWith(23400));

    fireEvent.change(input, { target: { value: "30" } });
    fireEvent.blur(input);
    await waitFor(() => expect(mocks.setTempoDailyTarget).toHaveBeenCalledWith(86400));
    expect(input.value).toBe("24");
  });

  it("defaults working days to Mon to Fri and persists toggles", async () => {
    render(<TimesheetSettings />);
    const group = screen.getByRole("group", { name: "Working days" });
    const buttons = [...group.querySelectorAll("button")];
    await waitFor(() =>
      expect(buttons.slice(0, 5).every((b) => b.getAttribute("aria-pressed") === "true")).toBe(
        true,
      ),
    );
    expect(buttons.slice(5).every((b) => b.getAttribute("aria-pressed") === "false")).toBe(true);

    fireEvent.click(buttons[5] ?? buttons[0] ?? group);
    expect(mocks.setUiState).toHaveBeenCalledWith(
      "timesheetWorkingDays",
      JSON.stringify([0, 1, 2, 3, 4, 5]),
    );
    expect(buttons[5]?.getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(buttons[0] ?? buttons[5] ?? group);
    expect(mocks.uiStore.get("timesheetWorkingDays")).toEqual([1, 2, 3, 4, 5]);
  });

  it("loads stored working days and rounding", async () => {
    mocks.uiStore.set("timesheetWorkingDays", [0, 1, 2, 3, 4, 6]);
    mocks.uiStore.set("timesheetRoundingMinutes", 15);
    render(<TimesheetSettings />);
    const sunday = screen.getByRole("button", { name: "Sun" });
    await waitFor(() => expect(sunday.getAttribute("aria-pressed")).toBe("true"));
    expect(screen.getByRole("button", { name: "Sat" }).getAttribute("aria-pressed")).toBe("false");
    expect((screen.getByLabelText("Round to") as HTMLSelectElement).value).toBe("15");
  });

  it("persists the rounding choice", async () => {
    render(<TimesheetSettings />);
    const select = (await screen.findByLabelText("Round to")) as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe("5"));
    expect([...select.options].map((option) => option.textContent)).toEqual([
      "5 min",
      "15 min",
      "Don't round",
    ]);
    fireEvent.change(select, { target: { value: "15" } });
    expect(mocks.setUiState).toHaveBeenCalledWith(
      "timesheetRoundingMinutes",
      JSON.stringify(15),
    );
    expect(select.value).toBe("15");
    fireEvent.change(select, { target: { value: "0" } });
    expect(mocks.setUiState).toHaveBeenCalledWith(
      "timesheetRoundingMinutes",
      JSON.stringify(0),
    );
    expect(select.value).toBe("0");
  });

  it("keeps the last working day selected", async () => {
    mocks.uiStore.set("timesheetWorkingDays", [2]);
    render(<TimesheetSettings />);
    const wed = screen.getByRole("button", { name: "Wed" });
    await waitFor(() => expect(wed.getAttribute("aria-pressed")).toBe("true"));
    expect((wed as HTMLButtonElement).disabled).toBe(true);
  });
});
