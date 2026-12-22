import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type {
  ActivitySpan,
  AiOverview,
  CacheChanged,
  ExternalItem,
  TempoDay,
  TempoEntry,
  TempoWeek,
  TrackingStatus,
} from "../bindings";

const mocks = vi.hoisted(() => ({
  tempoConnection: vi.fn(),
  tempoWeek: vi.fn(),
  cachedTickets: vi.fn(),
  logTime: vi.fn(),
  uiState: vi.fn(),
  setUiState: vi.fn(),
  calendarConnection: vi.fn(),
  githubConnection: vi.fn(),
  calendarEvents: vi.fn(),
  githubActivity: vi.fn(),
  spaces: vi.fn(),
  openExternal: vi.fn(),
  aiOverview: vi.fn(),
  aiTimesheetSuggestions: vi.fn(),
  aiCancel: vi.fn(),
  trackingStatus: vi.fn(),
  trackingSettings: vi.fn(),
  setTrackingRecording: vi.fn(),
  activitySpans: vi.fn(),
  listenCache: vi.fn(),
  unlisten: vi.fn(),
  uiStore: new Map<string, unknown>(),
  listeners: [] as ((event: { payload: CacheChanged }) => void)[],
}));

vi.mock("../bindings", () => ({
  TEMPO_DAILY_TARGET_DEFAULT: 27000,
  OPENCODE_KEY_URL: "https://opencode.ai/auth",
  commands: {
    tempoConnection: mocks.tempoConnection,
    tempoWeek: mocks.tempoWeek,
    cachedTickets: mocks.cachedTickets,
    logTime: mocks.logTime,
    uiState: mocks.uiState,
    setUiState: mocks.setUiState,
    calendarConnection: mocks.calendarConnection,
    githubConnection: mocks.githubConnection,
    calendarEvents: mocks.calendarEvents,
    githubActivity: mocks.githubActivity,
    spaces: mocks.spaces,
    openExternal: mocks.openExternal,
    aiOverview: mocks.aiOverview,
    aiTimesheetSuggestions: mocks.aiTimesheetSuggestions,
    aiCancel: mocks.aiCancel,
    trackingStatus: mocks.trackingStatus,
    trackingSettings: mocks.trackingSettings,
    setTrackingRecording: mocks.setTrackingRecording,
    activitySpans: mocks.activitySpans,
  },
  events: {
    cacheChanged: { listen: mocks.listenCache },
  },
}));

import { resetAiStoreForTests } from "../ai/request";
import { resetUiStateStoreForTests } from "../data/hooks";
import { ToastHost } from "../shell/Toast";
import {
  formatDay,
  formatWeekRange,
  weekDates,
  weekdayIndex,
  weekStart,
  WEEKDAY_LONG,
} from "./date";
import { computeHourRange, HOUR_PX } from "./layout";
import { localDate } from "../tempo/format";
import { TimesheetView } from "./TimesheetView";

const COLOURS: Record<string, string> = {
  HAL: "#e4572e",
  BRT: "#2e7dbd",
  MFC: "#b23a6f",
  OKA: "#5f8a2a",
  INT: "#6b7480",
};

function wall(date: string, hour: number, minute = 0): number {
  const [year, month, day] = date.split("-").map(Number);
  return Date.UTC(year ?? 1970, (month ?? 1) - 1, day ?? 1, hour, minute);
}

function entry(
  date: string,
  key: string,
  summary: string,
  hour: number,
  minute: number,
  durationMin: number,
  description = summary,
): TempoEntry {
  const prefix = key.split("-")[0] ?? "";
  return {
    tempoId: `t-${date}-${key}-${hour}-${minute}`,
    issueId: `issue-${key.toLowerCase()}`,
    issueKey: key,
    issueSummary: summary,
    spaceKey: prefix,
    spaceColour: COLOURS[prefix] ?? "#6b7480",
    started: wall(date, hour, minute),
    durationSeconds: durationMin * 60,
    description,
  };
}

function makeWeek(dateParam: string, entriesByDate: Map<string, TempoEntry[]>): TempoWeek {
  const dates = weekDates(dateParam);
  const days: TempoDay[] = dates.map((date, index) => {
    const entries = [...(entriesByDate.get(date) ?? [])].sort((a, b) => a.started - b.started);
    return {
      date,
      loggedSeconds: entries.reduce((sum, item) => sum + item.durationSeconds, 0),
      targetSeconds: index < 5 ? 27000 : 0,
      entries,
    };
  });
  return {
    days,
    loggedSeconds: days.reduce((sum, day) => sum + day.loggedSeconds, 0),
    targetSeconds: days.reduce((sum, day) => sum + day.targetSeconds, 0),
  };
}

let entriesByDate = new Map<string, TempoEntry[]>();
let today = "";
let dates: string[] = [];

function setTempoWeekData(map: Map<string, TempoEntry[]>) {
  entriesByDate = map;
  mocks.tempoWeek.mockImplementation((date: string) =>
    Promise.resolve({ status: "ok", data: makeWeek(date, entriesByDate) }),
  );
}

function aiSettings(overrides: Partial<AiOverview["settings"]> = {}): AiOverview["settings"] {
  return {
    provider: "openCodeGo",
    opencodeGoModel: "glm-5.3",
    opencodeZenModel: "claude-haiku-5-5",
    other: { baseUrl: "", model: "" },
    runMode: "manual",
    autoSummaries: false,
    autoSimilar: false,
    autoTimesheet: false,
    dailyLimit: 40,
    idleDays: 30,
    summaryThreshold: 8,
    similarScope: "sameSpace",
    likeMe: true,
    timesheetEnabled: true,
    privacy: {
      hideNames: true,
      hidePeople: true,
      hideContacts: true,
      hideSecrets: true,
      showSent: true,
      ttlDays: 7,
    },
    sensitiveWords: [],
    ...overrides,
  };
}

function aiOverview(overrides: Partial<AiOverview["settings"]> = {}, keys = { opencodeGo: true }): AiOverview {
  return {
    settings: aiSettings(overrides),
    chatgpt: { signedIn: false, email: null, needsSignIn: false, signingIn: false, lastError: null },
    keys: { opencodeGo: keys.opencodeGo, opencodeZen: false, other: false },
    usageToday: 0,
  };
}

function localMs(date: string, hour: number, minute = 0): number {
  const [year, month, day] = date.split("-").map(Number);
  return new Date(year ?? 1970, (month ?? 1) - 1, day ?? 1, hour, minute).getTime();
}

function externalItem(overrides: Partial<ExternalItem> & Pick<ExternalItem, "id" | "source" | "kind" | "title">): ExternalItem {
  return {
    at: localMs(today, 10, 0),
    end: null,
    allDay: false,
    detail: null,
    location: null,
    calendar: null,
    repo: null,
    url: null,
    number: null,
    ...overrides,
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 18, 10, 0, 0));
  vi.clearAllMocks();
  resetUiStateStoreForTests();
  resetAiStoreForTests();
  mocks.uiStore.clear();
  mocks.listeners = [];
  today = localDate(new Date());
  dates = weekDates(today);
  entriesByDate = new Map();
  setTempoWeekData(entriesByDate);
  mocks.tempoConnection.mockResolvedValue({
    status: "ok",
    data: { baseUrl: "https://api.tempo.io/4", lastSynced: 1000, lastError: null },
  });
  mocks.cachedTickets.mockResolvedValue({ status: "ok", data: [] });
  mocks.calendarConnection.mockResolvedValue({ status: "ok", data: null });
  mocks.githubConnection.mockResolvedValue({ status: "ok", data: null });
  mocks.calendarEvents.mockResolvedValue({ status: "ok", data: [] });
  mocks.githubActivity.mockResolvedValue({ status: "ok", data: [] });
  mocks.spaces.mockResolvedValue({
    status: "ok",
    data: Object.entries(COLOURS).map(([key, colour]) => ({
      space: { id: key, key, name: key },
      colour,
      count: 0,
    })),
  });
  mocks.openExternal.mockResolvedValue({ status: "ok", data: null });
  mocks.aiOverview.mockResolvedValue({ status: "ok", data: aiOverview() });
  mocks.aiTimesheetSuggestions.mockResolvedValue({
    status: "ok",
    data: { cards: [], cached: false, generatedAt: Date.now(), sent: "" },
  });
  mocks.aiCancel.mockResolvedValue({ status: "ok", data: null });
  mocks.logTime.mockResolvedValue({
    status: "ok",
    data: { connected: true, totalSeconds: 1800, entries: [] },
  });
  mocks.trackingStatus.mockResolvedValue({
    status: "ok",
    data: { mode: "automatic", recording: true, supported: true, accessibility: "allowed" },
  });
  mocks.setTrackingRecording.mockImplementation((recording: boolean) =>
    Promise.resolve({
      status: "ok",
      data: { mode: "onDemand", recording, supported: true, accessibility: "allowed" },
    }),
  );
  mocks.activitySpans.mockResolvedValue({ status: "ok", data: [] });
  mocks.trackingSettings.mockResolvedValue({
    status: "ok",
    data: {
      mode: "automatic",
      shortcut: "⌥⌘T",
      idlePauseMinutes: 5,
      retentionDays: 30,
      shortestActivitySeconds: 60,
    },
  });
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
  mocks.listenCache.mockImplementation((cb: (event: { payload: CacheChanged }) => void) => {
    mocks.listeners.push(cb);
    return Promise.resolve(mocks.unlisten);
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function renderView(overrides: Partial<Parameters<typeof TimesheetView>[0]> = {}) {
  const onOpenItem = vi.fn();
  const onOpenSettings = vi.fn();
  const onOpenAccounts = vi.fn();
  const result = render(
    <ToastHost>
      <TimesheetView
        onOpenItem={onOpenItem}
        onOpenSettings={onOpenSettings}
        onOpenAccounts={onOpenAccounts}
        {...overrides}
      />
    </ToastHost>,
  );
  return { ...result, onOpenItem, onOpenSettings, onOpenAccounts };
}

describe("TimesheetView day view", () => {
  it("shows the week strip, day totals, entries with full tooltips and opens tickets from keys", async () => {
    const items = [
      entry(today, "HAL-1", "Scanner sync logs", 10, 30, 30, "Traced Leeds depot failures"),
      entry(today, "BRT-2", "Invoice footer overlap", 10, 45, 45, "Fixed page two totals"),
      entry(today, "MFC-3", "Checkout 502", 14, 10, 5, "Quick check"),
      entry(today, "HAL-4", "Route cache review", 13, 0, 30, "Reproduced midday cache issue"),
    ];
    setTempoWeekData(new Map([[today, items]]));
    const { container, onOpenItem, onOpenSettings } = renderView();

    expect(await screen.findByText("Scanner sync logs")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Timesheet settings" })).toBeTruthy();
    expect(screen.getByTitle("Timesheet settings")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Week" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Day/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Today" })).toBeNull();

    const todayButton = screen
      .getAllByRole("button")
      .find((button) => button.getAttribute("aria-current") === "date");
    expect(todayButton).toBeTruthy();
    expect(todayButton?.textContent).toContain(formatDay(today));
    expect(todayButton?.textContent).toContain("/ 7h 30m");

    expect(container.querySelector(".ts-daytot")?.textContent).toBe("1h 50m / 7h 30m");

    const cards = [...container.querySelectorAll<HTMLElement>(".ts-ev")];
    expect(cards).toHaveLength(4);
    const hal = cards.find((card) => card.textContent?.includes("HAL-1"));
    expect(hal).toBeTruthy();
    expect(hal?.textContent).toContain("Traced Leeds depot failures");
    expect(hal?.textContent).toContain("30m");
    expect(hal?.style.getPropertyValue("--c")).toBe("#e4572e");
    expect(hal?.title).toContain("HAL-1");
    expect(hal?.title).toContain("Scanner sync logs");
    expect(hal?.title).toContain("Traced Leeds depot failures");
    expect(hal?.title).toContain("10:30-11:00");

    // Overlapping entries sit side by side.
    const brt = cards.find((card) => card.textContent?.includes("BRT-2"));
    expect(brt).toBeTruthy();
    expect(hal?.style.left).not.toBe(brt?.style.left);
    expect(hal?.style.width).toBe(brt?.style.width);

    // A 5-minute entry still has a readable row with its text.
    const tiny = cards.find((card) => card.textContent?.includes("MFC-3"));
    expect(tiny?.className).toContain("tiny");
    expect(tiny?.textContent).toContain("Checkout 502");
    expect(tiny?.textContent).toContain("5m");

    // The 13:00 worklog is placed at 13:00 wall clock, never shifted by a zone.
    const midday = cards.find((card) => card.textContent?.includes("HAL-4"));
    const now = new Date();
    const { startHour } = computeHourRange(items, {
      nowMinutes: now.getHours() * 60 + now.getMinutes(),
    });
    expect(midday?.style.top).toBe(`${((13 * 60 - startHour * 60) / 60) * HOUR_PX}px`);

    expect(container.querySelector(".ts-now")).not.toBeNull();
    expect(container.querySelector(".ts-lanes")?.textContent).toBe(
      "TempoActivityCalendar and GitHub",
    );

    fireEvent.click(within(hal as HTMLElement).getByRole("button", { name: "HAL-1" }));
    expect(onOpenItem).toHaveBeenCalledWith("ticket:HAL-1");
    fireEvent.click(screen.getByRole("button", { name: "Timesheet settings" }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it("marks a short entry row on an empty day with a calm message", async () => {
    renderView();
    await waitFor(() => expect(screen.getByRole("button", { name: "Log time" })).toBeTruthy());
    expect(
      await screen.findByText(`Nothing logged on ${WEEKDAY_LONG[weekdayIndex(today)]}`),
    ).toBeTruthy();
  });

  it("shows a weekend day when it has entries", async () => {
    const saturday = dates[5] ?? today;
    setTempoWeekData(new Map([[saturday, [entry(saturday, "HAL-1", "Weekend check", 10, 0, 45)]]]));
    renderView();
    await waitFor(() =>
      expect(screen.getAllByRole("button").some((b) => b.textContent?.includes(formatDay(saturday)))).toBe(
        true,
      ),
    );
  });
});

describe("TimesheetView navigation and live updates", () => {
  it("navigates to the previous week with a spinner and keeps the grid shape, then returns with Today", async () => {
    setTempoWeekData(new Map([[today, [entry(today, "HAL-1", "Today work", 9, 0, 30)]]]));
    let resolvePrev: (value: { status: "ok"; data: TempoWeek }) => void = () => {};
    renderView();
    await screen.findByText("Today work");

    const prevDate = dates[0] ? addDaysLocal(dates[0], -7) : today;
    const prevWeekData = makeWeek(prevDate, new Map());
    mocks.tempoWeek.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePrev = resolve;
        }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Previous week" }));
    expect(screen.getByRole("button", { name: "Today" })).toBeTruthy();
    expect(document.querySelector(".ts-nav-spin .spin")).not.toBeNull();
    expect(document.querySelector(".ts-cal")).not.toBeNull();
    const expectedRange = formatWeekRange(weekDates(prevDate)[0] ?? prevDate, weekDates(prevDate)[4] ?? prevDate);
    expect(document.querySelector(".ts-range")?.textContent).toBe(expectedRange);

    await waitFor(() => expect(mocks.tempoWeek).toHaveBeenCalledTimes(2));
    await act(async () => {
      resolvePrev({ status: "ok", data: prevWeekData });
    });
    await waitFor(() => expect(document.querySelector(".ts-nav-spin .spin")).toBeNull());
    expect(screen.queryByText("Today work")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Today" }));
    await screen.findByText("Today work");
    expect(screen.queryByRole("button", { name: "Today" })).toBeNull();
    expect(mocks.tempoWeek).toHaveBeenLastCalledWith(weekStart(today));
  });

  it("switches days within the week without fetching it again", async () => {
    setTempoWeekData(new Map([[today, [entry(today, "HAL-1", "Today work", 9, 0, 30)]]]));
    renderView();
    await screen.findByText("Today work");
    const calendar = document.querySelector(".ts-cal");
    const calls = mocks.tempoWeek.mock.calls.length;
    const days = [...document.querySelectorAll<HTMLButtonElement>(".ts-day")];
    const other = days.find((day) => day.getAttribute("aria-pressed") !== "true");
    expect(other).toBeDefined();
    fireEvent.click(other as HTMLButtonElement);
    await act(async () => {});
    expect(mocks.tempoWeek.mock.calls.length).toBe(calls);
    expect(document.querySelector(".ts-cal")).toBe(calendar);
    expect(document.querySelector(".ts-nav-spin .spin")).toBeNull();
  });

  it("refreshes when cacheChanged reports worklogs and cleans up its listener", async () => {
    renderView();
    await waitFor(() => expect(mocks.listeners.length).toBeGreaterThan(0));
    const before = mocks.tempoWeek.mock.calls.length;
    entriesByDate = new Map([[today, [entry(today, "HAL-9", "Logged from a ticket", 15, 5, 30)]]]);
    act(() => {
      for (const listener of [...mocks.listeners]) {
        listener({
          payload: { keys: ["HAL-9"], queries: [], spaces: false, worklogs: true },
        });
      }
    });
    expect(await screen.findByText("Logged from a ticket")).toBeTruthy();
    expect(mocks.tempoWeek.mock.calls.length).toBeGreaterThan(before);

    const after = mocks.tempoWeek.mock.calls.length;
    act(() => {
      for (const listener of [...mocks.listeners]) {
        listener({
          payload: { keys: [], queries: [], spaces: true, worklogs: false },
        });
      }
    });
    expect(mocks.tempoWeek.mock.calls.length).toBe(after);

    const clearSpy = vi.spyOn(globalThis, "clearInterval");
    const { unmount } = renderView();
    await waitFor(() => expect(mocks.listenCache.mock.calls.length).toBeGreaterThan(1));
    unmount();
    expect(mocks.unlisten).toHaveBeenCalled();
    expect(clearSpy).toHaveBeenCalled();
  });
});

function addDaysLocal(date: string, days: number): string {
  const [year, month, day] = date.split("-").map(Number);
  const d = new Date(Date.UTC(year ?? 1970, (month ?? 1) - 1, day ?? 1) + days * 86_400_000);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

describe("TimesheetView week view and logging", () => {
  it("shows the week as columns with start times, keys, summaries, durations and totals", async () => {
    const items = [
      entry(today, "HAL-1", "Scanner sync logs", 9, 0, 90, "Longer description"),
      entry(today, "INT-2", "Daily standup", 10, 30, 30),
    ];
    setTempoWeekData(new Map([[today, items]]));
    const { container, onOpenItem } = renderView();
    await screen.findByText("Scanner sync logs");

    fireEvent.click(screen.getByRole("button", { name: "Week" }));
    expect(screen.getByRole("heading", { name: "Week" })).toBeTruthy();
    expect(screen.getByText("09:00")).toBeTruthy();
    expect(screen.getByText("10:30")).toBeTruthy();
    expect(screen.getByText("/ 37h 30m")).toBeTruthy();
    expect(container.querySelectorAll(".ts-wcol").length).toBe(5);

    fireEvent.click(within(container.querySelector(".ts-wlist") as HTMLElement).getByRole("button", { name: "HAL-1" }));
    expect(onOpenItem).toHaveBeenCalledWith("ticket:HAL-1");
  });

  it("opens the log dialog from the header, reloads and shows the new entry after logging", async () => {
    setTempoWeekData(new Map());
    mocks.cachedTickets.mockResolvedValue({
      status: "ok",
      data: [
        {
          key: "HAL-482",
          summary: "Pallet scanner sync failing",
          spaceKey: "HAL",
          spaceColour: "#e4572e",
        },
      ],
    });
    mocks.logTime.mockImplementation(() => {
      setTempoWeekData(
        new Map([[today, [entry(today, "HAL-482", "Pallet scanner sync failing", 9, 0, 30, "Depot retest")]]]),
      );
      return Promise.resolve({
        status: "ok",
        data: { connected: true, totalSeconds: 1800, entries: [] },
      });
    });
    renderView();
    await waitFor(() =>
      expect((screen.getByRole("button", { name: "Log time" }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Log time" }));
    const dialog = await screen.findByRole("dialog", { name: "Log time" });
    expect((within(dialog).getByLabelText("Day") as HTMLSelectElement).value).toBe(today);
    expect((within(dialog).getByLabelText("Start time") as HTMLInputElement).value).toBe("09:00");

    fireEvent.change(within(dialog).getByLabelText("Ticket"), { target: { value: "HAL-482" } });
    fireEvent.click(await within(dialog).findByRole("button", { name: /HAL-482/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "30m" }));
    fireEvent.change(within(dialog).getByLabelText("Description"), {
      target: { value: "Depot retest" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Log 30m" }));

    expect(await screen.findByText("Depot retest")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(await screen.findByText("30m logged on HAL-482")).toBeTruthy();
    expect(mocks.logTime).toHaveBeenCalledWith("HAL-482", {
      date: today,
      startTime: "09:00",
      seconds: 1800,
      description: "Depot retest",
    });
  });

  it("opens the dialog prefilled from an empty day grid slot rounded to 15 minutes", async () => {
    setTempoWeekData(new Map());
    const { container } = renderView();
    await waitFor(() =>
      expect((screen.getByRole("button", { name: "Log time" }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );
    const lane = container.querySelector(".ts-lane") as HTMLElement;
    vi.spyOn(lane, "getBoundingClientRect").mockReturnValue({
      top: 0,
      left: 0,
      right: 600,
      bottom: 720,
      width: 600,
      height: 720,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    // 1.7 hours after 08:00 is 09:42, which rounds to 09:45.
    fireEvent.click(lane, { clientY: 1.7 * HOUR_PX });
    const dialog = await screen.findByRole("dialog", { name: "Log time" });
    expect((within(dialog).getByLabelText("Day") as HTMLSelectElement).value).toBe(today);
    expect((within(dialog).getByLabelText("Start time") as HTMLInputElement).value).toBe("09:45");
    expect(within(dialog).getByText("until 10:45")).toBeTruthy();
  });

  it("shows the not connected state with Connect Tempo and disables logging", async () => {
    mocks.tempoConnection.mockResolvedValue({ status: "ok", data: null });
    const { onOpenAccounts } = renderView();
    expect(await screen.findByText("Not connected to Tempo")).toBeTruthy();
    expect(mocks.tempoWeek).not.toHaveBeenCalled();
    expect((screen.getByRole("button", { name: "Log time" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    fireEvent.click(screen.getByRole("button", { name: "Connect Tempo" }));
    expect(onOpenAccounts).toHaveBeenCalledTimes(1);
  });

  it("falls back to opening Accounts through onOpenItem when no account handler is given", async () => {
    mocks.tempoConnection.mockResolvedValue({ status: "ok", data: null });
    const onOpenItem = vi.fn();
    render(
      <TimesheetView onOpenItem={onOpenItem} onOpenSettings={vi.fn()} />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Connect Tempo" }));
    expect(onOpenItem).toHaveBeenCalledWith("settings:accounts");
  });

  it("shows a calm error with retry when loading a week fails", async () => {
    mocks.tempoWeek.mockResolvedValue({
      status: "error",
      error: { kind: "network", message: "Can't reach Tempo" },
    });
    renderView();
    expect(await screen.findByText("Can't reach Tempo")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });
});

describe("TimesheetView calendar and GitHub lane", () => {
  const calendarFields = {
    status: "ok" as const,
    data: { lastSynced: 1000, lastError: null },
  };
  const githubFields = {
    status: "ok" as const,
    data: { login: "sam-okafor", lastSynced: 1000, lastError: null },
  };

  it("shows neither connected state with a link to Settings › Accounts", async () => {
    const { onOpenAccounts } = renderView();
    expect(await screen.findByText("Calendar and GitHub aren't connected")).toBeTruthy();
    expect(mocks.calendarEvents).not.toHaveBeenCalled();
    expect(mocks.githubActivity).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Settings › Accounts" }));
    expect(onOpenAccounts).toHaveBeenCalledTimes(1);
  });

  it("shows calendar events when only calendar is connected and opens Log time prefilled", async () => {
    mocks.calendarConnection.mockResolvedValue(calendarFields);
    mocks.calendarEvents.mockResolvedValue({
      status: "ok",
      data: [
        externalItem({
          id: "cal-1",
          source: "calendar",
          kind: "event",
          title: "Daily standup",
          at: localMs(today, 10, 30),
          end: localMs(today, 11, 0),
          location: "Room 1",
          calendar: "Work",
        }),
      ],
    });
    renderView();
    const card = await screen.findByRole("button", { name: /Daily standup/ });
    expect(card.className).toContain("calendar");
    expect(screen.queryByText("Calendar and GitHub aren't connected")).toBeNull();
    expect(mocks.githubActivity).not.toHaveBeenCalled();

    fireEvent.click(card);
    const dialog = await screen.findByRole("dialog", { name: "Log time" });
    expect((within(dialog).getByLabelText("Day") as HTMLSelectElement).value).toBe(today);
    expect((within(dialog).getByLabelText("Start time") as HTMLInputElement).value).toBe("10:30");
    expect((within(dialog).getByLabelText("Duration") as HTMLInputElement).value).toBe("30m");
    expect((within(dialog).getByLabelText("Description") as HTMLInputElement).value).toBe(
      "Daily standup",
    );
    expect((within(dialog).getByLabelText("Ticket") as HTMLInputElement).value).toBe("");
    expect(within(dialog).getByText("until 11:00")).toBeTruthy();
    expect(mocks.logTime).not.toHaveBeenCalled();
  });

  it("shows GitHub activity when only GitHub is connected, colours mentioned keys and opens the dialog from the card", async () => {
    mocks.githubConnection.mockResolvedValue(githubFields);
    mocks.githubActivity.mockResolvedValue({
      status: "ok",
      data: [
        externalItem({
          id: "commit-1",
          source: "github",
          kind: "commit",
          title: "HAL-482: trim depot codes",
          detail: "Branch HAL-482-trim-depot-code",
          repo: "halden/portal",
          url: "https://github.com/halden/portal/commit/mock",
          at: localMs(today, 9, 15),
        }),
      ],
    });
    const { onOpenItem } = renderView();
    const key = (await screen.findByText("HAL-482")) as HTMLElement;
    expect(key.style.getPropertyValue("--c")).toBe("#e4572e");
    expect(screen.getByText("halden/portal")).toBeTruthy();
    expect(screen.getByText("trim depot codes")).toBeTruthy();
    expect(screen.getByText("Commit")).toBeTruthy();
    expect(mocks.calendarEvents).not.toHaveBeenCalled();

    const openOnGithub = screen.getByRole("button", { name: "Open on GitHub" });
    fireEvent.click(openOnGithub);
    expect(mocks.openExternal).toHaveBeenCalledWith("https://github.com/halden/portal/commit/mock");
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.click(screen.getByText("trim depot codes"));
    const dialog = await screen.findByRole("dialog", { name: "Log time" });
    expect((within(dialog).getByLabelText("Ticket") as HTMLInputElement).value).toBe("HAL-482");
    expect((within(dialog).getByLabelText("Start time") as HTMLInputElement).value).toBe("09:15");
    expect((within(dialog).getByLabelText("Description") as HTMLInputElement).value).toBe(
      "HAL-482: trim depot codes",
    );
    expect((within(dialog).getByLabelText("Duration") as HTMLInputElement).value).toBe("1h");
    expect(mocks.logTime).not.toHaveBeenCalled();
    expect(onOpenItem).not.toHaveBeenCalled();
  });

  it("shows all GitHub pull request kinds and both sources together", async () => {
    mocks.calendarConnection.mockResolvedValue(calendarFields);
    mocks.githubConnection.mockResolvedValue(githubFields);
    mocks.calendarEvents.mockResolvedValue({
      status: "ok",
      data: [
        externalItem({
          id: "cal-1",
          source: "calendar",
          kind: "event",
          title: "Client call",
          at: localMs(today, 14, 15),
          end: localMs(today, 14, 45),
        }),
      ],
    });
    mocks.githubActivity.mockResolvedValue({
      status: "ok",
      data: [
        externalItem({
          id: "pr-open",
          source: "github",
          kind: "pullRequestOpened",
          title: "Open invoice fix",
          repo: "brightwell/billing",
          number: 88,
          at: localMs(today, 8, 0),
        }),
        externalItem({
          id: "pr-merge",
          source: "github",
          kind: "pullRequestMerged",
          title: "Merged route cache",
          repo: "halden/portal",
          number: 231,
          at: localMs(today, 8, 30),
        }),
        externalItem({
          id: "pr-review",
          source: "github",
          kind: "pullRequestReviewed",
          title: "Reviewed depot export",
          repo: "halden/portal",
          number: 145,
          at: localMs(today, 9, 0),
        }),
      ],
    });
    renderView();
    expect(await screen.findByText("Client call")).toBeTruthy();
    expect(await screen.findByText("Open invoice fix")).toBeTruthy();
    expect(screen.getByText("PR opened")).toBeTruthy();
    expect(screen.getByText("PR merged")).toBeTruthy();
    expect(screen.getByText("PR reviewed")).toBeTruthy();
    expect(mocks.calendarEvents).toHaveBeenCalledWith(today, today);
    expect(mocks.githubActivity).toHaveBeenCalledWith(today, today);
  });

  it("keeps GitHub items visible if calendar loading fails", async () => {
    mocks.calendarConnection.mockResolvedValue(calendarFields);
    mocks.githubConnection.mockResolvedValue(githubFields);
    mocks.calendarEvents.mockResolvedValue({
      status: "error",
      error: { kind: "network", message: "Can't reach the calendar" },
    });
    mocks.githubActivity.mockResolvedValue({
      status: "ok",
      data: [
        externalItem({
          id: "commit-2",
          source: "github",
          kind: "commit",
          title: "Tidy webhook retry backoff",
          repo: "halden/portal",
          at: localMs(today, 11, 20),
        }),
      ],
    });
    renderView();
    expect(await screen.findByText("Tidy webhook retry backoff")).toBeTruthy();
    expect(screen.queryByText("Calendar and GitHub aren't connected")).toBeNull();
  });

  it("reloads integrations when cacheChanged reports integrations", async () => {
    renderView();
    await waitFor(() => expect(mocks.listeners.length).toBeGreaterThan(0));
    const calCalls = mocks.calendarConnection.mock.calls.length;
    const ghCalls = mocks.githubConnection.mock.calls.length;
    act(() => {
      for (const listener of [...mocks.listeners]) {
        listener({
          payload: { keys: [], queries: [], spaces: false, worklogs: false, integrations: true },
        });
      }
    });
    await waitFor(() => expect(mocks.calendarConnection.mock.calls.length).toBeGreaterThan(calCalls));
    expect(mocks.githubConnection.mock.calls.length).toBeGreaterThan(ghCalls);
  });
});

describe("TimesheetView suggestions", () => {
  const cards = [
    {
      ticketKey: "HAL-482",
      ticketSummary: "Pallet scanner sync failing",
      durationSeconds: 3900,
      description: "Traced Leeds sync failures to a trailing space in the depot code",
    },
    {
      ticketKey: "BRT-1039",
      ticketSummary: "Invoice PDF footer",
      durationSeconds: 3600,
      description: "Fixed invoice footer overlap",
    },
  ];

  it("requests suggestions on click with a spinner, adds to Log time and dismisses cards", async () => {
    let resolveSuggest: (value: {
      status: "ok";
      data: {
        cards: typeof cards;
        cached: boolean;
        generatedAt: number;
        sent: string;
      };
    }) => void = () => {};
    mocks.aiTimesheetSuggestions.mockReturnValue(
      new Promise((resolve) => {
        resolveSuggest = resolve;
      }),
    );
    renderView();
    const suggest = await screen.findByRole("button", { name: "Suggest" });
    expect(suggest.querySelector(".ico")).not.toBeNull();
    expect(mocks.aiTimesheetSuggestions).not.toHaveBeenCalled();

    fireEvent.click(suggest);
    await waitFor(() => expect(mocks.aiTimesheetSuggestions).toHaveBeenCalledTimes(1));
    const args = mocks.aiTimesheetSuggestions.mock.calls[0];
    expect((args?.[0] as { day: string }).day).toBe(today);
    expect(typeof args?.[1]).toBe("string");
    expect(args?.[2]).toBe(false);
    const busy = screen.getByRole("button", { name: "Suggest" });
    expect(busy.getAttribute("aria-busy")).toBe("true");
    expect(busy.querySelector(".spin")).not.toBeNull();
    expect(busy.querySelector(".ico")).toBeNull();

    await act(async () => {
      resolveSuggest({
        status: "ok",
        data: { cards, cached: false, generatedAt: 1, sent: "prompt" },
      });
    });
    expect(await screen.findByText("Pallet scanner sync failing")).toBeTruthy();
    expect(screen.getByText("1h 05m")).toBeTruthy();
    expect(
      screen.getByText("Traced Leeds sync failures to a trailing space in the depot code"),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Redo" })).toBeTruthy();
    expect(Number(screen.getByRole("button", { name: "Redo" }).querySelector(".ico") ? 1 : 0)).toBe(1);

    const dismissButtons = screen.getAllByRole("button", { name: "Dismiss" });
    fireEvent.click(dismissButtons[0] as HTMLElement);
    expect(screen.queryByText("Pallet scanner sync failing")).toBeNull();
    expect(screen.getByText("Invoice PDF footer")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    const dialog = await screen.findByRole("dialog", { name: "Log time" });
    expect((within(dialog).getByLabelText("Ticket") as HTMLInputElement).value).toBe("BRT-1039");
    expect((within(dialog).getByLabelText("Duration") as HTMLInputElement).value).toBe("1h");
    expect((within(dialog).getByLabelText("Description") as HTMLInputElement).value).toBe(
      "Fixed invoice footer overlap",
    );
    expect(mocks.logTime).not.toHaveBeenCalled();
  });

  it("shows a single quiet line where AI is off or not set up, with a link to Settings › AI", async () => {
    mocks.aiOverview.mockResolvedValue({
      status: "ok",
      data: aiOverview({ timesheetEnabled: false }),
    });
    const { onOpenItem } = renderView();
    expect(await screen.findByText(/Timesheet suggestions are off in/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Suggest" })).toBeNull();
    expect(mocks.aiTimesheetSuggestions).not.toHaveBeenCalled();
    const link = screen.getByRole("button", { name: "Settings › AI" });
    fireEvent.click(link);
    expect(onOpenItem).toHaveBeenCalledWith("settings:ai");
  });

  it("shows not set up when the provider has no key", async () => {
    mocks.aiOverview.mockResolvedValue({
      status: "ok",
      data: aiOverview({}, { opencodeGo: false }),
    });
    renderView();
    expect(await screen.findByText(/AI isn't set up in/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Suggest" })).toBeNull();
  });

  it("automatically requests suggestions in automatic mode once per day and input", async () => {
    mocks.aiOverview.mockResolvedValue({
      status: "ok",
      data: aiOverview({ runMode: "automatic", autoTimesheet: true }),
    });
    mocks.aiTimesheetSuggestions.mockResolvedValue({
      status: "ok",
      data: { cards, cached: false, generatedAt: 1, sent: "prompt" },
    });
    renderView();
    await waitFor(() => expect(mocks.aiTimesheetSuggestions).toHaveBeenCalledTimes(1));
    expect(mocks.aiTimesheetSuggestions.mock.calls[0]?.[2]).toBe(true);
    expect(await screen.findByText("Pallet scanner sync failing")).toBeTruthy();
    expect(mocks.aiTimesheetSuggestions).toHaveBeenCalledTimes(1);
  });
});


describe("TimesheetView activity lane and Tracking button", () => {
  function activity(
    id: number,
    startMin: number,
    endMin: number,
    appName: string,
    title: string | null,
    extra: Partial<ActivitySpan> = {},
  ): ActivitySpan {
    const base = new Date(2026, 11, 18, 0, 0).getTime();
    return {
      id,
      started: base + startMin * 60_000,
      ended: base + endMin * 60_000,
      appId: `id.${appName}`,
      appName,
      title,
      ...extra,
    };
  }

  function activitySeconds(
    id: number,
    startSec: number,
    endSec: number,
    appName: string,
    title: string | null,
    extra: Partial<ActivitySpan> = {},
  ): ActivitySpan {
    const base = new Date(2026, 11, 18, 10, 0).getTime();
    return {
      id,
      started: base + startSec * 1000,
      ended: base + endSec * 1000,
      appId: `id.${appName}`,
      appName,
      title,
      ...extra,
    };
  }

  it("renders faded activity cards with tooltips, merging tiny runs and overlapping blocks", async () => {
    mocks.activitySpans.mockImplementation((date: string) =>
      Promise.resolve({
        status: "ok",
        data:
          date === today
            ? [
                activity(1, 8 * 60 + 31, 9 * 60 + 20, "VS Code", "halden-driver-app · routes.ts"),
                activitySeconds(2, 0, 20, "Chrome", "Jira", { site: "jira.halden.example" }),
                activitySeconds(3, 20, 40, "Slack", "#support"),
                activitySeconds(4, 40, 60, "Terminal", "npm test"),
                activity(5, 11 * 60, 12 * 60, "Chrome", "Overlapping window"),
                activity(6, 11 * 60 + 30, 12 * 60 + 30, "Zoom", "Weekly call"),
              ]
            : [],
      }),
    );
    const { container } = renderView();
    const code = (await screen.findByText("halden-driver-app · routes.ts")).closest(
      ".ts-act",
    ) as HTMLElement;
    expect(code).toBeTruthy();
    expect(code.classList.contains("ts-act")).toBe(true);
    expect(code.title).toContain("VS Code");
    expect(code.title).toContain("halden-driver-app · routes.ts");
    expect(code.title).toContain("08:31-09:20");
    expect(code.style.top).not.toBe("");

    const switching = (await screen.findByText("Several apps")).closest(".ts-act") as HTMLElement;
    expect(switching.classList.contains("mixed")).toBe(true);
    expect(switching.textContent).toContain("Chrome · jira.halden.example, Slack, Terminal");
    expect(switching.title).toContain("3 quick switches: ");
    expect(switching.title).toContain("Terminal · npm test");
    expect(switching.title).toContain("Chrome · jira.halden.example");

    const overlapA = (await screen.findByText("Overlapping window")).closest(
      ".ts-act",
    ) as HTMLElement;
    const overlapB = (await screen.findByText("Weekly call")).closest(".ts-act") as HTMLElement;
    expect(overlapA.style.left).not.toBe(overlapB.style.left);
    expect(overlapA.style.width).toBe(overlapB.style.width);

    // Changing to another day with no activity shows the empty line.
    const otherDay = screen.getByRole("button", { name: new RegExp(formatDay(dates[0] ?? "")) });
    fireEvent.click(otherDay);
    expect(await screen.findByText("No activity recorded")).toBeTruthy();
    expect(container.querySelectorAll(".ts-act")).toHaveLength(0);
  });

  it("renders ticket cards with Space colour, full tooltip and opens the ticket on click", async () => {
    mocks.activitySpans.mockResolvedValue({
      status: "ok",
      data: [
        activity(20, 10 * 60, 10 * 60 + 10, "Quay", null, {
          appId: "app.quay.desktop",
          ticketKey: "HAL-482",
          ticketSummary: "Pallet scanner sync failing at the Leeds depot after the evening handover",
        }),
      ],
    });
    const { onOpenItem } = renderView();
    const card = (await screen.findByText("Pallet scanner sync failing", { exact: false })).closest(
      ".ts-act",
    ) as HTMLElement;
    expect(card.classList.contains("ticket")).toBe(true);
    const key = card.querySelector(".ts-act-key") as HTMLElement;
    expect(key.textContent).toBe("HAL-482");
    expect(card.style.getPropertyValue("--c")).toBe(COLOURS.HAL);
    expect(card.title).toContain("HAL-482");
    expect(card.title).toContain(
      "Pallet scanner sync failing at the Leeds depot after the evening handover",
    );
    fireEvent.click(card);
    expect(onOpenItem).toHaveBeenCalledWith("ticket:HAL-482");
  });

  it("groups colliding short activity, expands on click, opens a ticket line and closes on Escape or outside click", async () => {
    mocks.activitySpans.mockResolvedValue({
      status: "ok",
      data: [
        activity(30, 10 * 60, 10 * 60 + 10, "Quay", null, {
          appId: "app.quay.desktop",
          ticketKey: "HAL-482",
          ticketSummary: "Pallet scanner sync failing",
        }),
        activity(31, 10 * 60 + 10, 10 * 60 + 14, "VS Code", "footer.ts"),
        activity(32, 10 * 60 + 40, 10 * 60 + 45, "Chrome", "Docs", {
          site: "docs.halden.example",
        }),
      ],
    });
    const { container, onOpenItem } = renderView();
    expect(await screen.findByText("3 activities")).toBeTruthy();
    const group = container.querySelector(".ts-act.group") as HTMLElement;
    expect(group).toBeTruthy();
    expect(group.querySelectorAll(".ts-act-row")).toHaveLength(1);
    expect(screen.getByText("2 more")).toBeTruthy();
    const header = within(group).getByRole("button", { name: /3 activities/ });
    expect(header.getAttribute("aria-expanded")).toBe("false");
    // Collapsed ticket lines are not buttons; expanding reveals them.
    expect(within(group).queryByRole("button", { name: /HAL-482/ })).toBeNull();

    fireEvent.click(header);
    expect(header.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Fewer")).toBeTruthy();
    expect(within(group).getAllByText("docs.halden.example").length).toBeGreaterThan(0);
    const ticketLine = within(group).getByRole("button", { name: /HAL-482/ });
    expect(ticketLine.classList.contains("ts-act-row")).toBe(true);
    expect(ticketLine.style.getPropertyValue("--c")).toBe(COLOURS.HAL);
    fireEvent.click(ticketLine);
    expect(onOpenItem).toHaveBeenCalledWith("ticket:HAL-482");

    fireEvent.keyDown(window, { key: "Escape" });
    expect(header.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Fewer")).toBeNull();

    fireEvent.click(header);
    expect(header.getAttribute("aria-expanded")).toBe("true");
    fireEvent.pointerDown(document.body);
    expect(header.getAttribute("aria-expanded")).toBe("false");
  });

  it("shows browser sites on cards and uses the shortest activity shown setting", async () => {
    mocks.activitySpans.mockResolvedValue({
      status: "ok",
      data: [
        activity(21, 10 * 60, 10 * 60 + 5, "Chrome", "Docs page", {
          site: "docs.halden.example",
          url: "https://docs.halden.example/scanner/sync",
        }),
      ],
    });
    const first = renderView();
    const siteCard = (await screen.findByText(/docs\.halden\.example/)).closest(
      ".ts-act",
    ) as HTMLElement;
    expect(siteCard).toBeTruthy();
    expect(siteCard.textContent).toContain("docs.halden.example");
    expect(siteCard.title).toContain("https://docs.halden.example/scanner/sync");
    first.unmount();

    mocks.trackingSettings.mockResolvedValue({
      status: "ok",
      data: {
        mode: "automatic",
        shortcut: "⌥⌘T",
        idlePauseMinutes: 5,
        retentionDays: 30,
        shortestActivitySeconds: 300,
      },
    });
    mocks.activitySpans.mockResolvedValue({
      status: "ok",
      data: [
        activity(22, 10 * 60, 10 * 60 + 2, "Chrome", "Docs page", {
          site: "docs.halden.example",
        }),
      ],
    });
    const second = renderView();
    // A two minute span has no card at the 5 minute setting and no neighbour
    // to absorb it, so it is hidden rather than drawing a sliver.
    await waitFor(() => expect(second.container.querySelectorAll(".ts-act")).toHaveLength(0));
    expect(screen.queryByText("Several apps")).toBeNull();
  });

  it("shows plain state lines for off, unsupported, denied and empty activity", async () => {
    const setStatus = (status: TrackingStatus) => {
      mocks.trackingStatus.mockResolvedValue({ status: "ok", data: status });
    };

    setStatus({
      mode: "off",
      recording: false,
      supported: true,
      accessibility: "allowed",
    });
    const off = renderView();
    expect(await screen.findByText("Tracking is off")).toBeTruthy();
    expect(off.container.querySelectorAll(".ts-act")).toHaveLength(0);
    off.unmount();

    setStatus({
      mode: "off",
      recording: false,
      supported: false,
      accessibility: "unsupported",
    });
    const unsupported = renderView();
    expect(await screen.findByText("Activity tracking isn't supported")).toBeTruthy();
    unsupported.unmount();

    setStatus({
      mode: "automatic",
      recording: true,
      supported: true,
      accessibility: "notAllowed",
    });
    mocks.activitySpans.mockResolvedValue({
      status: "ok",
      data: [
        {
          id: 7,
          started: new Date(2026, 11, 18, 9, 0).getTime(),
          ended: new Date(2026, 11, 18, 9, 30).getTime(),
          appId: "com.apple.Safari",
          appName: "Safari",
          title: null,
        },
      ],
    });
    const denied = renderView();
    expect(await screen.findByText("Allow Accessibility for titles")).toBeTruthy();
    const card = await screen.findByText("Safari");
    expect(card.closest(".ts-act")?.textContent).not.toContain("undefined");
    expect((card.closest(".ts-act") as HTMLElement).title).toContain("09:00-09:30");
    denied.unmount();

    setStatus({
      mode: "automatic",
      recording: true,
      supported: true,
      accessibility: "allowed",
    });
    mocks.activitySpans.mockResolvedValue({ status: "ok", data: [] });
    renderView();
    expect(await screen.findByText("No activity recorded")).toBeTruthy();
  });

  it("header Tracking button opens settings except in On demand, where it toggles recording", async () => {
    mocks.trackingStatus.mockResolvedValue({
      status: "ok",
      data: { mode: "automatic", recording: true, supported: true, accessibility: "allowed" },
    });
    const automatic = renderView();
    const tracking = await screen.findByRole("button", { name: "Tracking" });
    expect(tracking.querySelector(".rec")?.classList.contains("off")).toBe(false);
    fireEvent.click(tracking);
    expect(automatic.onOpenSettings).toHaveBeenCalledTimes(1);
    expect(mocks.setTrackingRecording).not.toHaveBeenCalled();
    automatic.unmount();

    mocks.trackingStatus.mockResolvedValue({
      status: "ok",
      data: { mode: "onDemand", recording: false, supported: true, accessibility: "allowed" },
    });
    const onDemand = renderView();
    const toggle = await screen.findByRole("button", { name: "Tracking" });
    await waitFor(() =>
      expect(toggle.querySelector(".rec")?.classList.contains("off")).toBe(true),
    );
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(toggle);
    await waitFor(() => expect(mocks.setTrackingRecording).toHaveBeenCalledWith(true));
    await waitFor(() =>
      expect(toggle.querySelector(".rec")?.classList.contains("off")).toBe(false),
    );
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(onDemand.onOpenSettings).not.toHaveBeenCalled();
    fireEvent.click(toggle);
    await waitFor(() => expect(mocks.setTrackingRecording).toHaveBeenCalledWith(false));
    await waitFor(() =>
      expect(toggle.querySelector(".rec")?.classList.contains("off")).toBe(true),
    );
  });
});
