import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import type {
  Panel,
  SpaceSummary,
  TempoConnection,
  TempoDay,
  TempoEntry,
  TempoWeek,
} from "../bindings";
import { localDate } from "./format";
import { TempoTodayPanel, TempoWeekPanel } from "./TempoPanels";

const mocks = vi.hoisted(() => ({
  tempoConnection: vi.fn(),
  tempoWeek: vi.fn(),
  listenCache: vi.fn(),
}));

vi.mock("../bindings", () => ({
  commands: {
    tempoConnection: mocks.tempoConnection,
    tempoWeek: mocks.tempoWeek,
  },
  events: {
    cacheChanged: { listen: mocks.listenCache },
  },
}));

const TODAY = localDate();

const connection: TempoConnection = {
  baseUrl: "https://api.tempo.io/4",
  lastSynced: 1_000_000,
  lastError: null,
};

const todayPanel: Panel = {
  id: "tempo-today",
  title: "Today in Tempo",
  accent: "#1d6b57",
  width: "third",
  tall: false,
  kind: { type: "tempoToday" },
};

const weekPanel: Panel = {
  id: "tempo-week",
  title: "Week in Tempo",
  accent: "#1d6b57",
  width: "third",
  tall: false,
  kind: { type: "tempoWeek" },
};

function entry(overrides: Partial<TempoEntry> & { tempoId: string }): TempoEntry {
  return {
    issueId: `issue-${overrides.tempoId}`,
    issueKey: "HAL-1",
    issueSummary: "Summary",
    started: Date.UTC(2026, 11, 18, 8, 30),
    durationSeconds: 1800,
    description: "Description",
    ...overrides,
  };
}

function day(
  date: string,
  loggedSeconds: number,
  targetSeconds: number,
  entries: TempoEntry[] = [],
): TempoDay {
  return { date, loggedSeconds, targetSeconds, entries };
}

function week(days: TempoDay[], loggedSeconds?: number, targetSeconds?: number): TempoWeek {
  return {
    days,
    loggedSeconds: loggedSeconds ?? days.reduce((sum, item) => sum + item.loggedSeconds, 0),
    targetSeconds: targetSeconds ?? days.reduce((sum, item) => sum + item.targetSeconds, 0),
  };
}

function weekForToday(todayDay: TempoDay): TempoWeek {
  return week([
    day("2026-12-14", 0, 27000),
    day("2026-12-15", 0, 27000),
    day("2026-12-16", 0, 27000),
    todayDay,
    day("2026-12-18", 0, 27000),
    day("2026-12-19", 0, 0),
    day("2026-12-20", 0, 0),
  ]);
}

const spaces: SpaceSummary[] = [
  { space: { id: "1", key: "HAL", name: "Halden Logistics" }, colour: "#e4572e", source: "logo", count: 1 },
  { space: { id: "2", key: "BRT", name: "Brightwell Foods" }, colour: "#2e7dbd", source: "logo", count: 2 },
];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listenCache.mockResolvedValue(() => {});
  mocks.tempoConnection.mockResolvedValue({ status: "ok", data: connection });
  mocks.tempoWeek.mockResolvedValue({
    status: "ok",
    data: weekForToday(day(TODAY, 0, 27000)),
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("TempoTodayPanel", () => {
  it("shows the sum, bar and entries in start order with Space colours", async () => {
    const entries: TempoEntry[] = [
      entry({
        tempoId: "mfc",
        issueKey: "MFC-214",
        issueSummary: null,
        description: "",
        started: Date.UTC(2026, 11, 18, 14, 10),
        durationSeconds: 3300,
      }),
      entry({
        tempoId: "brt",
        issueKey: "BRT-1039",
        issueSummary: "Invoice PDF footer",
        started: Date.UTC(2026, 11, 18, 11, 0),
        durationSeconds: 6000,
      }),
      entry({
        tempoId: "int",
        issueKey: "INT-12",
        issueSummary: "Daily standup",
        started: Date.UTC(2026, 11, 18, 10, 30),
        durationSeconds: 1800,
      }),
      entry({
        tempoId: "hal",
        issueKey: "HAL-479",
        issueSummary: "Driver app route cache",
        started: Date.UTC(2026, 11, 18, 8, 30),
        durationSeconds: 6300,
      }),
      entry({
        tempoId: "oka",
        issueKey: "OKA-74",
        issueSummary: null,
        description: "Webhook retry backoff",
        started: Date.UTC(2026, 11, 18, 13, 15),
        durationSeconds: 3300,
      }),
    ];
    mocks.tempoWeek.mockResolvedValue({
      status: "ok",
      data: weekForToday(day(TODAY, 20700, 27000, entries)),
    });
    const onOpenItem = vi.fn();
    const { container } = render(
      <TempoTodayPanel panel={todayPanel} spaces={spaces} onOpenItem={onOpenItem} />,
    );
    await screen.findByText("Driver app route cache");

    expect(container.querySelector(".panel-h h2")?.textContent).toBe("Today in Tempo");
    expect(container.querySelector(".tempo-sum strong")?.textContent).toBe("5h 45m");
    expect(container.querySelector(".tempo-sum span")?.textContent).toBe("/ 7h 30m");
    const bar = container.querySelector(".bar");
    expect(bar?.classList.contains("over")).toBe(false);
    expect((bar?.querySelector("span") as HTMLElement | null)?.style.width).toBe("76.7%");

    const rows = Array.from(container.querySelectorAll(".wl-list li"));
    expect(rows).toHaveLength(5);
    expect(rows.map((row) => row.querySelector(".key")?.textContent)).toEqual([
      "HAL-479",
      "INT-12",
      "BRT-1039",
      "OKA-74",
      "MFC-214",
    ]);
    expect(rows.map((row) => row.querySelector(".when")?.textContent)).toEqual([
      "08:30-10:15",
      "10:30-11:00",
      "11:00-12:40",
      "13:15-14:10",
      "14:10-15:05",
    ]);
    expect(rows.map((row) => row.querySelector(".dur")?.textContent)).toEqual([
      "1h 45m",
      "30m",
      "1h 40m",
      "55m",
      "55m",
    ]);
    expect(rows.map((row) => row.querySelector(".what")?.textContent)).toEqual([
      "Driver app route cache",
      "Daily standup",
      "Invoice PDF footer",
      "Webhook retry backoff",
      "MFC-214",
    ]);
    expect(
      (rows[0]?.querySelector(".key") as HTMLElement | null)?.style.getPropertyValue("--c"),
    ).toBe("#e4572e");
    expect(
      (rows[2]?.querySelector(".key") as HTMLElement | null)?.style.getPropertyValue("--c"),
    ).toBe("#2e7dbd");
    expect(
      (rows[1]?.querySelector(".key") as HTMLElement | null)?.style.getPropertyValue("--c"),
    ).toBe("var(--text-3)");

    const timesheet = screen.getByRole("button", { name: "Timesheet" });
    expect(timesheet.className).toBe("btn ghost sm");
    fireEvent.click(timesheet);
    expect(onOpenItem).toHaveBeenCalledWith("timesheet");
  });

  it("marks the bar over when logged passes the target", async () => {
    mocks.tempoWeek.mockResolvedValue({
      status: "ok",
      data: weekForToday(day(TODAY, 39900, 27000)),
    });
    const { container } = render(<TempoTodayPanel panel={todayPanel} />);
    await screen.findByText("11h 05m");
    expect(container.querySelector(".tempo-sum strong")?.textContent).toBe("11h 05m");
    expect(container.querySelector(".tempo-sum span")?.textContent).toBe("/ 7h 30m");
    const bar = container.querySelector(".bar");
    expect(bar?.classList.contains("over")).toBe(true);
    expect((bar?.querySelector("span") as HTMLElement | null)?.style.width).toBe("100%");
  });

  it("hides the target and bar on a zero-target weekend day", async () => {
    mocks.tempoWeek.mockResolvedValue({
      status: "ok",
      data: weekForToday(day(TODAY, 7200, 0)),
    });
    const { container } = render(<TempoTodayPanel panel={todayPanel} />);
    await screen.findByText("2h");
    expect(container.querySelector(".tempo-sum strong")?.textContent).toBe("2h");
    expect(container.querySelector(".tempo-sum span")).toBeNull();
    expect(container.querySelector(".bar")).toBeNull();
    expect(screen.getByText("Nothing logged yet")).toBeTruthy();
  });

  it("shows an empty message with zero logged", async () => {
    const { container } = render(<TempoTodayPanel panel={todayPanel} />);
    await screen.findByText("Nothing logged yet");
    expect(container.querySelector(".tempo-sum strong")?.textContent).toBe("0m");
    expect(container.querySelector(".bar span")?.getAttribute("style")).toContain("width: 0%");
    expect(container.querySelector(".wl-list")).toBeNull();
  });

  it("shows Not connected and opens Settings", async () => {
    mocks.tempoConnection.mockResolvedValue({ status: "ok", data: null });
    const onOpenItem = vi.fn();
    const { container } = render(
      <TempoTodayPanel panel={todayPanel} onOpenItem={onOpenItem} />,
    );
    await screen.findByText("Not connected");
    const button = screen.getByRole("button", { name: "Connect Tempo" });
    expect(button.className).toBe("btn sm");
    fireEvent.click(button);
    expect(onOpenItem).toHaveBeenCalledWith("settings");
    expect(container.querySelector(".tempo-body.tempo-off")).not.toBeNull();
  });

  it("shows the last sync error under the sum", async () => {
    mocks.tempoConnection.mockResolvedValue({
      status: "ok",
      data: { ...connection, lastError: "Tempo API 503" },
    });
    const { container } = render(<TempoTodayPanel panel={todayPanel} />);
    await screen.findByText("0m");
    const tag = container.querySelector(".tag.warn");
    expect(tag?.textContent).toBe("Tempo sync failed");
    expect(tag?.getAttribute("title")).toBe("Tempo API 503");
  });

  it("shows nothing but reserves height while the first load is pending", () => {
    mocks.tempoConnection.mockReturnValue(new Promise(() => {}));
    const { container } = render(<TempoTodayPanel panel={todayPanel} />);
    const body = container.querySelector(".tempo-body.is-loading");
    expect(body).not.toBeNull();
    expect(body?.textContent).toBe("");
    expect(body?.getAttribute("aria-busy")).toBe("true");
    expect(container.querySelector(".spin")).toBeNull();
  });
});

describe("TempoWeekPanel", () => {
  const baseDays = [
    day("2021-03-01", 27000, 27000),
    day("2021-03-02", 27900, 27000),
    day("2021-03-03", 27000, 27000),
    day(TODAY, 24600, 27000),
    day("2021-03-05", 0, 27000),
    day("2021-03-06", 0, 0),
    day("2021-03-07", 0, 0),
  ];

  it("shows Monday to Friday bars, part shading, footer and bold today", async () => {
    mocks.tempoWeek.mockResolvedValue({
      status: "ok",
      data: week(baseDays, 106500, 135000),
    });
    const { container } = render(<TempoWeekPanel panel={weekPanel} />);
    await screen.findByText("This week");

    const bars = container.querySelector(".week-bars") as HTMLElement;
    expect(bars.style.gridTemplateColumns).toBe("repeat(5, 1fr)");
    const columns = Array.from(bars.querySelectorAll(":scope > div"));
    expect(columns.map((column) => column.textContent)).toEqual([
      "Mon",
      "Tue",
      "Wed",
      "Thu",
      "Fri",
    ]);

    const mon = columns[0]?.querySelector("i") as HTMLElement;
    const tue = columns[1]?.querySelector("i") as HTMLElement;
    const thu = columns[3]?.querySelector("i") as HTMLElement;
    expect(mon.getAttribute("title")).toBe("Mon 7h 30m");
    expect(mon.className).toBe("");
    expect(mon.style.height).toBe("87px");
    expect(tue.className).toBe("");
    expect(tue.style.height).toBe("90px");
    expect(thu.className).toBe("part");
    expect(thu.getAttribute("title")).toBe("Thu 6h 50m");
    expect(thu.style.height).toBe("79px");
    expect(columns[3]?.querySelector("b")?.textContent).toBe("Thu");
    expect(columns[0]?.querySelector("b")).toBeNull();

    expect(container.querySelector(".week-foot span")?.textContent).toBe("This week");
    expect(container.querySelector(".week-foot b")?.textContent).toBe(
      "29h 35m / 37h 30m",
    );
  });

  it("adds weekend columns only when they have logged time", async () => {
    const days = [...baseDays];
    days[5] = day("2021-03-06", 3600, 0);
    days[6] = day("2021-03-07", 1800, 0);
    mocks.tempoWeek.mockResolvedValue({ status: "ok", data: week(days, 111900, 135000) });
    const { container } = render(<TempoWeekPanel panel={weekPanel} />);
    await screen.findByText("This week");
    const bars = container.querySelector(".week-bars") as HTMLElement;
    expect(bars.style.gridTemplateColumns).toBe("repeat(7, 1fr)");
    const columns = Array.from(bars.querySelectorAll(":scope > div"));
    expect(columns.map((column) => column.textContent)).toEqual([
      "Mon",
      "Tue",
      "Wed",
      "Thu",
      "Fri",
      "Sat",
      "Sun",
    ]);
    const sat = columns[5]?.querySelector("i") as HTMLElement;
    const sun = columns[6]?.querySelector("i") as HTMLElement;
    expect(sat.getAttribute("title")).toBe("Sat 1h");
    expect(sat.className).toBe("");
    expect(sun.getAttribute("title")).toBe("Sun 30m");
    expect(sun.className).toBe("");
  });

  it("shows Not connected with Connect Tempo", async () => {
    mocks.tempoConnection.mockResolvedValue({ status: "ok", data: null });
    const onOpenItem = vi.fn();
    render(<TempoWeekPanel panel={weekPanel} onOpenItem={onOpenItem} />);
    await screen.findByText("Not connected");
    fireEvent.click(screen.getByRole("button", { name: "Connect Tempo" }));
    expect(onOpenItem).toHaveBeenCalledWith("settings");
  });

  it("reserves its body height while the first load is pending", () => {
    mocks.tempoConnection.mockReturnValue(new Promise(() => {}));
    const { container } = render(<TempoWeekPanel panel={weekPanel} />);
    const bars = container.querySelector(".week-bars.is-loading");
    expect(bars).not.toBeNull();
    expect(bars?.getAttribute("aria-busy")).toBe("true");
    expect(bars?.children.length).toBe(0);
    expect(container.querySelector(".week-foot.is-loading")).not.toBeNull();
    expect(container.querySelector(".spin")).toBeNull();
  });
});
