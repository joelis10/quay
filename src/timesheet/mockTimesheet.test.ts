import { afterEach, describe, expect, it } from "vitest";
import { clearMocks } from "@tauri-apps/api/mocks";
import { commands } from "../bindings";
import { installMockBackend } from "../dev/mockBackend";
import { localDate } from "../tempo/format";
import { addDays, weekStart } from "./date";

afterEach(() => {
  clearMocks();
  window.localStorage.clear();
  window.history.replaceState({}, "", "/");
});

describe("timesheet mock data", () => {
  it("serves a believable week with overlaps, a 5-minute entry and a long description", async () => {
    installMockBackend();
    const today = localDate(new Date());
    const thisWeek = await commands.tempoWeek(today);
    if (thisWeek.status !== "ok") throw new Error("no week");
    const prevMonday = addDays(weekStart(today), -7);
    const lastWeek = await commands.tempoWeek(prevMonday);
    if (lastWeek.status !== "ok") throw new Error("no previous week");

    const entries = [...thisWeek.data.days, ...lastWeek.data.days].flatMap((day) => day.entries);
    expect(entries.length).toBeGreaterThan(15);
    expect(entries.some((entry) => entry.durationSeconds === 5 * 60)).toBe(true);
    expect(entries.some((entry) => entry.description.length > 150)).toBe(true);
    expect(entries.some((entry) => entry.spaceColour && entry.spaceKey)).toBe(true);

    const overlapping = entries.some((entry) =>
      entries.some(
        (other) =>
          other.tempoId !== entry.tempoId &&
          other.started < entry.started + entry.durationSeconds * 1000 &&
          entry.started < other.started + other.durationSeconds * 1000,
      ),
    );
    expect(overlapping).toBe(true);

    const previousWeekDays = lastWeek.data.days.filter((day) => day.entries.length > 0);
    expect(previousWeekDays.length).toBeGreaterThanOrEqual(4);
    expect(lastWeek.data.days[5]?.entries.length).toBeGreaterThan(0);
  });

  it("shows logged time on the right day at the right start time", async () => {
    installMockBackend();
    const today = localDate(new Date());
    const date = addDays(today, -1);
    const written = await commands.logTime("HAL-482", {
      date,
      startTime: "13:00",
      seconds: 1800,
      description: "Logged from the dialog",
    });
    expect(written.status).toBe("ok");
    const week = await commands.tempoWeek(date);
    if (week.status !== "ok") throw new Error("no week");
    const day = week.data.days.find((item) => item.date === date);
    const entry = day?.entries.find((item) => item.description === "Logged from the dialog");
    expect(entry).toBeTruthy();
    expect(entry?.durationSeconds).toBe(1800);
    expect(entry?.issueKey).toBe("HAL-482");
    expect(entry?.issueSummary).toBe("Pallet scanner sync failing");
    const started = new Date(entry?.started ?? 0);
    expect(started.getUTCHours()).toBe(13);
    expect(started.getUTCMinutes()).toBe(0);
  });

  it("filters cached tickets by key or summary", async () => {
    installMockBackend();
    const byKey = await commands.cachedTickets("hal-482", 8);
    if (byKey.status !== "ok") throw new Error("no tickets");
    expect(byKey.data.map((ticket) => ticket.key)).toContain("HAL-482");
    const bySummary = await commands.cachedTickets("invoice", 8);
    if (bySummary.status !== "ok") throw new Error("no tickets");
    expect(bySummary.data.map((ticket) => ticket.key)).toContain("BRT-1039");
    expect(bySummary.data[0]?.spaceColour).toBe("#2e7dbd");
  });

  it("has long summaries and overlapping short entries under ?content=worst", async () => {
    window.history.replaceState({}, "", "/?content=worst");
    installMockBackend();
    const today = localDate(new Date());
    const week = await commands.tempoWeek(today);
    if (week.status !== "ok") throw new Error("no week");
    const day = week.data.days.find((item) => item.date === today);
    expect(day?.entries).toHaveLength(14);
    expect(day?.entries.every((entry) => (entry.issueSummary ?? "").length >= 200)).toBe(true);
    expect(day?.entries.every((entry) => entry.description.length > 100)).toBe(true);
  });
});

describe("timesheet integration mock data", () => {
  it("connects calendar and GitHub by default and serves items for the selected day", async () => {
    installMockBackend();
    const today = localDate(new Date());
    const calendar = await commands.calendarConnection();
    expect(calendar).toMatchObject({ status: "ok", data: { lastError: null } });
    const github = await commands.githubConnection();
    expect(github).toMatchObject({ status: "ok", data: { login: "sam-okafor" } });
    const events = await commands.calendarEvents(today, today);
    if (events.status !== "ok") throw new Error("no calendar events");
    expect(events.data.length).toBeGreaterThanOrEqual(2);
    expect(events.data.every((item) => item.source === "calendar")).toBe(true);
    expect(events.data.some((item) => item.end != null && item.end > item.at)).toBe(true);
    const activity = await commands.githubActivity(today, today);
    if (activity.status !== "ok") throw new Error("no github activity");
    expect(activity.data.some((item) => item.kind === "commit")).toBe(true);
    expect(activity.data.some((item) => item.title.includes("HAL-482"))).toBe(true);
    expect(activity.data.some((item) => item.repo === "halden/portal")).toBe(true);
  });

  it("turns integrations off with ?github=off&calendar=off", async () => {
    window.history.replaceState({}, "", "/?github=off&calendar=off");
    installMockBackend();
    expect(await commands.calendarConnection()).toEqual({ status: "ok", data: null });
    expect(await commands.githubConnection()).toEqual({ status: "ok", data: null });
  });

  it("serves AI suggestions for the day and more under ?content=worst", async () => {
    installMockBackend();
    const today = localDate(new Date());
    const input = {
      day: today,
      tracked: [],
      calendar: [],
      github: [],
      recentTickets: [{ key: "HAL-482", summary: "Pallet scanner sync failing" }],
    };
    const normal = await commands.aiTimesheetSuggestions(input, "req-1", false);
    if (normal.status !== "ok") throw new Error("no suggestions");
    expect(normal.data.cards).toHaveLength(4);
    expect(normal.data.cards[0]?.ticketKey).toBe("HAL-482");
    expect(normal.data.cards.every((card) => card.ticketKey.length > 0)).toBe(true);

    clearMocks();
    window.localStorage.clear();
    window.history.replaceState({}, "", "/?content=worst");
    installMockBackend();
    const worst = await commands.aiTimesheetSuggestions(input, "req-2", false);
    if (worst.status !== "ok") throw new Error("no worst suggestions");
    expect(worst.data.cards).toHaveLength(8);
  });

  it("shows a few days of calendar and GitHub data", async () => {
    installMockBackend();
    const today = localDate(new Date());
    const yesterday = addDays(today, -1);
    const first = await commands.githubActivity(yesterday, yesterday);
    const second = await commands.githubActivity(today, today);
    if (first.status !== "ok" || second.status !== "ok") throw new Error("no github activity");
    expect(first.data[0]?.id).not.toBe(second.data[0]?.id);
    expect(first.data.length).toBe(second.data.length);
  });
});
