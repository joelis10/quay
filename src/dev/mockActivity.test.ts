import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ActivityRule,
  ActivityRuleDraft,
  ActivitySpan,
  RecentActivityApp,
  RecentActivitySite,
  TrackingSettings,
  TrackingStatus,
} from "../bindings";

const emit = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("../bindings", () => ({
  events: {
    cacheChanged: { emit },
    trackingStatusChanged: { emit },
  },
}));

import { createMockActivity, type MockActivity } from "./mockActivity";

function todayString(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(
    now.getDate(),
  ).padStart(2, "0")}`;
}

async function call<T>(mock: MockActivity, cmd: string, payload: Record<string, unknown> = {}) {
  const result = mock.handle(cmd, payload);
  expect(result).toBeDefined();
  return (await result) as T;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("mock activity data", () => {
  it("serves realistic activity for today with titles and recent apps", async () => {
    const mock = createMockActivity({ params: new URLSearchParams(), worst: false, macos: true });
    const status = await call<TrackingStatus>(mock, "tracking_status");
    expect(status).toEqual({
      mode: "automatic",
      recording: true,
      supported: true,
      accessibility: "allowed",
      idlePause: "available",
    });
    const spans = await call<ActivitySpan[]>(mock, "activity_spans", { date: todayString() });
    expect(spans.length).toBeGreaterThan(15);
    expect(spans.some((span) => span.appName === "Chrome" && span.title?.includes("HAL-479"))).toBe(
      true,
    );
    // The rapid-switch run is twelve tiny spans for display merging.
    const shorts = spans.filter((span) => span.ended - span.started < 120_000);
    expect(shorts.length).toBe(12);
    const apps = await call<RecentActivityApp[]>(mock, "activity_recent_apps", { limit: 10 });
    expect(apps.some((app) => app.appId === "com.google.Chrome")).toBe(true);
    expect(apps.some((app) => app.appName === "VS Code")).toBe(true);
    const rules = await call<ActivityRule[]>(mock, "activity_rules");
    expect(rules.map((rule) => rule.name)).toContain("Spotify");
    const settings = await call<TrackingSettings>(mock, "tracking_settings");
    expect(settings).toMatchObject({
      mode: "automatic",
      shortcut: "⌥⌘T",
      idlePauseMinutes: 5,
      retentionDays: 30,
      shortestActivitySeconds: 60,
    });
    // Browser spans carry a site and URL, and ticket spans carry the key and summary.
    expect(spans.some((span) => span.appName === "Chrome" && span.site === "jira.halden.example")).toBe(
      true,
    );
    expect(spans.some((span) => (span.url ?? "").startsWith("https://"))).toBe(true);
    expect(
      spans.some(
        (span) =>
          span.ticketKey === "HAL-479" &&
          span.ticketSummary === "Driver app shows yesterday's routes",
      ),
    ).toBe(true);
    expect(apps.some((app) => app.appId === "app.quay.desktop")).toBe(false);
    const sites = await call<RecentActivitySite[]>(mock, "activity_recent_sites", { limit: 10 });
    expect(sites.map((item) => item.site)).toContain("jira.halden.example");
    expect(sites[0]?.lastUsed).toBeGreaterThan(sites[1]?.lastUsed ?? 0);
    expect(await call(mock, "set_activity_context", { context: null })).toBe(null);
  });

  it("honours ?tracking=off and ?tracking=unsupported", async () => {
    const off = createMockActivity({ params: new URLSearchParams("tracking=off"), worst: false, macos: true });
    expect(await call<TrackingStatus>(off, "tracking_status")).toEqual({
      mode: "off",
      recording: false,
      supported: true,
      accessibility: "allowed",
      idlePause: "available",
    });
    expect(await call<ActivitySpan[]>(off, "activity_spans", { date: todayString() })).toEqual([]);

    const unsupported = createMockActivity({
      params: new URLSearchParams("tracking=unsupported"),
      worst: false,
      macos: true,
    });
    expect(await call<TrackingStatus>(unsupported, "tracking_status")).toEqual({
      mode: "off",
      recording: false,
      supported: false,
      accessibility: "unsupported",
      idlePause: "unavailable",
    });
  });

  it("honours ?tracking=denied: app-only spans until Allow is pressed", async () => {
    const mock = createMockActivity({
      params: new URLSearchParams("tracking=denied"),
      worst: false,
      macos: true,
    });
    const status = await call<TrackingStatus>(mock, "tracking_status");
    expect(status.accessibility).toBe("notAllowed");
    expect(status.recording).toBe(true);
    const spans = await call<ActivitySpan[]>(mock, "activity_spans", { date: todayString() });
    expect(spans.length).toBeGreaterThan(0);
    expect(spans.every((span) => span.title === null)).toBe(true);

    const after = await call<TrackingStatus>(mock, "request_activity_permission");
    expect(after.accessibility).toBe("allowed");
    expect(emit).toHaveBeenCalled();
  });

  it("serves installed browsers and honours saved disabled browsers", async () => {
    const mock = createMockActivity({ params: new URLSearchParams(), worst: false, macos: true });
    const list = await call<{ appId: string; name: string; icon: string | null; capability: string }[]>(
      mock,
      "installed_browsers",
      { refresh: false },
    );
    expect(list.map((browser) => browser.name)).toEqual([
      "Arc",
      "Firefox",
      "Google Chrome",
      "Helium",
      "Ladybird",
      "Safari",
    ]);
    expect(list.find((browser) => browser.name === "Ladybird")?.icon).toBeNull();
    expect(list.find((browser) => browser.name === "Safari")?.capability).toBe("sites");
    const refreshed = await call<{ appId: string }[]>(mock, "installed_browsers", { refresh: true });
    expect(refreshed.map((browser) => browser.appId)).toEqual(list.map((browser) => browser.appId));

    const saved = await call<TrackingSettings>(mock, "save_tracking_settings", {
      settings: {
        mode: "automatic",
        shortcut: "⌥⌘T",
        idlePauseMinutes: 5,
        retentionDays: 30,
        shortestActivitySeconds: 60,
        disabledBrowsers: [" com.google.chrome ", "COM.GOOGLE.CHROME", ""],
      },
    });
    expect(saved.disabledBrowsers).toEqual(["com.google.chrome"]);
    // Stored history stays; only pending/open and current activity respect the switch.
    const spans = await call<ActivitySpan[]>(mock, "activity_spans", { date: todayString() });
    expect(spans.some((span) => span.appId === "com.google.Chrome")).toBe(true);
    const tray = await call<{ current: unknown }>(mock, "tray_activity", { date: todayString() });
    expect(tray.current).toBeNull();
    const granular = await call<TrackingSettings>(mock, "set_disabled_browsers", {
      browsers: ["org.mozilla.firefox"],
    });
    expect(granular.disabledBrowsers).toEqual(["org.mozilla.firefox"]);
    expect(granular.mode).toBe("automatic");

    const none = createMockActivity({
      params: new URLSearchParams("browsers=none"),
      worst: false,
      macos: true,
    });
    expect(await call(none, "installed_browsers", { refresh: false })).toEqual([]);
  });

  it("saves modes and validated shortcuts and toggles On demand recording", async () => {
    const mock = createMockActivity({ params: new URLSearchParams(), worst: false, macos: true });
    await expect(
      mock.handle("save_tracking_settings", {
        settings: { mode: "onDemand", shortcut: "bad", idlePauseMinutes: 5, retentionDays: 30 },
      }),
    ).rejects.toMatchObject({ kind: "invalid" });

    const saved = await call<TrackingSettings>(mock, "save_tracking_settings", {
      settings: {
        mode: "onDemand",
        shortcut: "option+command+y",
        idlePauseMinutes: 10,
        retentionDays: 90,
        shortestActivitySeconds: 120,
      },
    });
    expect(saved).toEqual({
      mode: "onDemand",
      shortcut: "⌥⌘Y",
      idlePauseMinutes: 10,
      retentionDays: 90,
      shortestActivitySeconds: 120,
      disabledBrowsers: [],
      readBrowserSites: false,
      readChromiumHistory: false,
    });
    // Invalid display thresholds fall back to one minute.
    const fallback = await call<TrackingSettings>(mock, "save_tracking_settings", {
      settings: { ...saved, shortestActivitySeconds: 45 },
    });
    expect(fallback.shortestActivitySeconds).toBe(60);
    expect(await call<TrackingStatus>(mock, "tracking_status")).toEqual({
      mode: "onDemand",
      recording: false,
      supported: true,
      accessibility: "allowed",
      idlePause: "available",
    });
    const on = await call<TrackingStatus>(mock, "set_tracking_recording", { recording: true });
    expect(on.recording).toBe(true);
    const off = await call<TrackingStatus>(mock, "set_tracking_recording", { recording: false });
    expect(off.recording).toBe(false);

    await call(mock, "save_tracking_settings", {
      settings: { ...saved, mode: "automatic" },
    });
    await expect(
      mock.handle("set_tracking_recording", { recording: true }),
    ).rejects.toMatchObject({ kind: "invalid" });
  });

  it("adds, dedupes and removes rules and deletes a day of activity", async () => {
    const mock = createMockActivity({ params: new URLSearchParams(), worst: false, macos: true });
    const draft: ActivityRuleDraft = {
      list: "only",
      kind: "title",
      name: "Quay",
      value: "Quay",
    };
    const added = await call<ActivityRule>(mock, "add_activity_rule", { rule: draft });
    expect(added).toMatchObject(draft);
    const renamed = await call<ActivityRule>(mock, "add_activity_rule", {
      rule: { ...draft, name: "Quay app", value: "quay" },
    });
    expect(renamed.id).toBe(added.id);
    expect(renamed.name).toBe("Quay app");
    let rules = await call<ActivityRule[]>(mock, "activity_rules");
    expect(rules.filter((rule) => rule.list === "only")).toHaveLength(1);
    await call(mock, "remove_activity_rule", { id: added.id });
    rules = await call<ActivityRule[]>(mock, "activity_rules");
    expect(rules.some((rule) => rule.id === added.id)).toBe(false);

    await call(mock, "delete_activity_day", { date: todayString() });
    expect(emit).toHaveBeenCalled();
  });

  it("accepts and normalises site rules with recent site suggestions", async () => {
    const mock = createMockActivity({ params: new URLSearchParams(), worst: false, macos: true });
    const site = await call<ActivityRule>(mock, "add_activity_rule", {
      rule: { list: "ignore", kind: "site", name: "Docs", value: "https://www.Docs.Example.com/path" },
    });
    expect(site).toMatchObject({ kind: "site", value: "docs.example.com", name: "Docs" });
    await expect(
      mock.handle("add_activity_rule", {
        rule: { list: "ignore", kind: "site", name: "Bad", value: "not a domain" },
      }),
    ).rejects.toMatchObject({ kind: "invalid" });
    const recent = await call<RecentActivitySite[]>(mock, "activity_recent_sites", { limit: 5 });
    expect(recent.some((item) => item.site === "docs.halden.example")).toBe(true);
    const rules = await call<ActivityRule[]>(mock, "activity_rules");
    expect(rules.some((rule) => rule.kind === "site" && rule.value === "youtube.com")).toBe(true);
    expect(rules.some((rule) => rule.value === "docs.example.com")).toBe(true);
  });

  it("removes a day of activity again", async () => {
    const mock = createMockActivity({ params: new URLSearchParams(), worst: false, macos: true });
    await call(mock, "delete_activity_day", { date: todayString() });
    expect(await call<ActivitySpan[]>(mock, "activity_spans", { date: todayString() })).toEqual([]);
    expect(emit).toHaveBeenCalled();
  });

  it("filters activity spans and recent sites through ignore and only-these rules", async () => {
    const mock = createMockActivity({ params: new URLSearchParams(), worst: false, macos: true });
    const before = await call<ActivitySpan[]>(mock, "activity_spans", { date: todayString() });
    expect(before.some((span) => span.site === "docs.halden.example")).toBe(true);
    await call(mock, "add_activity_rule", {
      rule: { list: "ignore", kind: "site", name: "Halden docs", value: "docs.halden.example" },
    });
    const ignored = await call<ActivitySpan[]>(mock, "activity_spans", { date: todayString() });
    expect(ignored.some((span) => span.site === "docs.halden.example")).toBe(false);
    expect(ignored.some((span) => span.site === "jira.halden.example")).toBe(true);
    let sites = await call<RecentActivitySite[]>(mock, "activity_recent_sites", { limit: 20 });
    expect(sites.some((item) => item.site === "docs.halden.example")).toBe(false);
    expect(sites.some((item) => item.site === "jira.halden.example")).toBe(true);

    const only = createMockActivity({ params: new URLSearchParams(), worst: false, macos: true });
    await call(only, "set_activity_context", {
      context: { ticketKey: "HAL-900", summary: "Only test ticket" },
    });
    await call(only, "add_activity_rule", {
      rule: { list: "only", kind: "app", name: "Chrome", value: "com.google.Chrome" },
    });
    const allowed = await call<ActivitySpan[]>(only, "activity_spans", { date: todayString() });
    expect(allowed.length).toBeGreaterThan(0);
    expect(allowed.every((span) => span.appId === "com.google.Chrome")).toBe(true);
    expect(allowed.some((span) => span.ticketKey === "HAL-900")).toBe(false);
    sites = await call<RecentActivitySite[]>(only, "activity_recent_sites", { limit: 20 });
    expect(sites.every((item) => item.site.endsWith(".example"))).toBe(true);
    expect(sites.some((item) => item.site === "docs.halden.example")).toBe(true);
  });

  it("stores ticket context that affects mock activity spans until cleared", async () => {
    const mock = createMockActivity({ params: new URLSearchParams(), worst: false, macos: true });
    await expect(
      mock.handle("set_activity_context", {
        context: { ticketKey: "bad", summary: "No" },
      }),
    ).rejects.toMatchObject({ kind: "invalid" });
    await call(mock, "set_activity_context", {
      context: { ticketKey: "hal-901", summary: "A fictional ticket" },
    });
    let spans = await call<ActivitySpan[]>(mock, "activity_spans", { date: todayString() });
    const ticket = spans.find((span) => span.ticketKey === "HAL-901");
    expect(ticket).toBeDefined();
    expect(ticket?.ticketSummary).toBe("A fictional ticket");
    expect(ticket?.appId).toBe("app.quay.desktop");
    await call(mock, "set_activity_context", { context: null });
    spans = await call<ActivitySpan[]>(mock, "activity_spans", { date: todayString() });
    expect(spans.some((span) => span.ticketKey === "HAL-901")).toBe(false);
  });

  it("normalises IDN site rules to punycode", async () => {
    const mock = createMockActivity({ params: new URLSearchParams(), worst: false, macos: true });
    const saved = await call<ActivityRule>(mock, "add_activity_rule", {
      rule: { list: "ignore", kind: "site", name: "Bücher", value: "Bücher.example" },
    });
    expect(saved.value).toBe("xn--bcher-kva.example");
  });
});
