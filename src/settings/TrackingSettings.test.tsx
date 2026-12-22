import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type {
  ActivityRule,
  ActivityRuleDraft,
  RecentActivityApp,
  RecentActivitySite,
  TrackingSettings,
  TrackingStatus,
} from "../bindings";

const mocks = vi.hoisted(() => ({
  trackingSettings: vi.fn(),
  saveTrackingSettings: vi.fn(),
  trackingStatus: vi.fn(),
  requestActivityPermission: vi.fn(),
  activityRules: vi.fn(),
  addActivityRule: vi.fn(),
  removeActivityRule: vi.fn(),
  activityRecentApps: vi.fn(),
  activityRecentSites: vi.fn(),
  listenStatus: vi.fn(),
}));

vi.mock("../bindings", () => ({
  commands: {
    trackingSettings: mocks.trackingSettings,
    saveTrackingSettings: mocks.saveTrackingSettings,
    trackingStatus: mocks.trackingStatus,
    requestActivityPermission: mocks.requestActivityPermission,
    activityRules: mocks.activityRules,
    addActivityRule: mocks.addActivityRule,
    removeActivityRule: mocks.removeActivityRule,
    activityRecentApps: mocks.activityRecentApps,
    activityRecentSites: mocks.activityRecentSites,
    uiState: vi.fn().mockResolvedValue({ status: "ok", data: null }),
    setUiState: vi.fn().mockResolvedValue({ status: "ok", data: null }),
  },
  events: {
    cacheChanged: { listen: vi.fn().mockResolvedValue(() => {}), emit: vi.fn() },
    trackingStatusChanged: { listen: mocks.listenStatus, emit: vi.fn() },
  },
}));

import { ToastHost } from "../shell/Toast";
import { ActivityRulesBlock, TrackingSettingsBlock } from "./TrackingSettings";

let settings: TrackingSettings;
let status: TrackingStatus;
let rules: ActivityRule[];
let recentApps: RecentActivityApp[];
let recentSites: RecentActivitySite[];
let nextRuleId = 10;

const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

beforeEach(() => {
  vi.clearAllMocks();
  settings = {
    mode: "off",
    shortcut: "⌥⌘T",
    idlePauseMinutes: 5,
    retentionDays: 30,
    shortestActivitySeconds: 60,
    readBrowserSites: false,
  };
  status = {
    mode: "off",
    recording: false,
    supported: true,
    accessibility: "allowed",
  };
  rules = [
    { id: 1, list: "ignore", kind: "app", name: "Spotify", value: "com.spotify.client" },
    { id: 2, list: "ignore", kind: "title", name: "Private windows", value: "Private" },
  ];
  recentApps = [
    { appId: "com.google.Chrome", appName: "Chrome", lastUsed: 2000 },
    { appId: "com.microsoft.VSCode", appName: "VS Code", lastUsed: 1000 },
  ];
  recentSites = [
    { site: "docs.halden.example", lastUsed: 2000 },
    { site: "jira.brightwell.example", lastUsed: 1000 },
  ];
  nextRuleId = 10;

  mocks.trackingSettings.mockImplementation(() =>
    Promise.resolve({ status: "ok", data: clone(settings) }),
  );
  mocks.trackingStatus.mockImplementation(() =>
    Promise.resolve({ status: "ok", data: clone(status) }),
  );
  mocks.requestActivityPermission.mockImplementation(() => {
    status = { ...status, accessibility: "allowed" };
    return Promise.resolve({ status: "ok", data: clone(status) });
  });
  mocks.saveTrackingSettings.mockImplementation((next: TrackingSettings) => {
    if (next.shortcut === "bad") {
      return Promise.resolve({
        status: "error",
        error: { kind: "invalid", message: "Use one key with modifiers, like ⌥⌘T" },
      });
    }
    settings = { ...next };
    status = {
      ...status,
      mode: settings.mode,
      recording:
        status.supported &&
        (settings.mode === "automatic" || (settings.mode === "onDemand" && status.recording)),
    };
    return Promise.resolve({ status: "ok", data: clone(settings) });
  });
  mocks.activityRules.mockImplementation(() =>
    Promise.resolve({ status: "ok", data: clone(rules) }),
  );
  mocks.activityRecentApps.mockImplementation(() =>
    Promise.resolve({ status: "ok", data: clone(recentApps) }),
  );
  mocks.activityRecentSites.mockImplementation(() =>
    Promise.resolve({ status: "ok", data: clone(recentSites) }),
  );
  mocks.addActivityRule.mockImplementation((draft: ActivityRuleDraft) => {
    const existing = rules.find(
      (rule) =>
        rule.list === draft.list &&
        rule.kind === draft.kind &&
        rule.value.toLowerCase() === draft.value.toLowerCase(),
    );
    if (existing) {
      existing.name = draft.name;
      existing.value = draft.value;
      return Promise.resolve({ status: "ok", data: clone(existing) });
    }
    const saved: ActivityRule = { id: nextRuleId++, ...draft };
    rules.push(saved);
    return Promise.resolve({ status: "ok", data: clone(saved) });
  });
  mocks.removeActivityRule.mockImplementation((id: number) => {
    rules = rules.filter((rule) => rule.id !== id);
    return Promise.resolve({ status: "ok", data: null });
  });
  mocks.listenStatus.mockResolvedValue(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

function renderTracking() {
  return render(
    <ToastHost>
      <TrackingSettingsBlock />
    </ToastHost>,
  );
}

function renderRules() {
  return render(
    <ToastHost>
      <ActivityRulesBlock />
    </ToastHost>,
  );
}

describe("Settings › Timesheet › Tracking block", () => {
  it("loads settings and saves mode, idle pause and retention choices", async () => {
    renderTracking();
    const modeGroup = await screen.findByRole("group", { name: "Tracking mode" });
    const buttons = within(modeGroup).getAllByRole("button");
    expect(buttons.map((button) => button.textContent)).toEqual([
      "Automatic",
      "On demand",
      "Off",
    ]);
    expect(screen.getByText("Stays on this computer.")).toBeTruthy();
    expect(within(modeGroup).getByRole("button", { name: "Off" }).getAttribute("aria-pressed")).toBe(
      "true",
    );

    // Shortcut row is hidden unless On demand is selected.
    expect(screen.queryByLabelText("Shortcut")).toBeNull();
    fireEvent.click(within(modeGroup).getByRole("button", { name: "On demand" }));
    await waitFor(() =>
      expect(screen.getByLabelText("Shortcut")).toBeTruthy(),
    );
    expect(settings.mode).toBe("onDemand");
    expect(mocks.saveTrackingSettings).toHaveBeenLastCalledWith({
      ...settings,
      mode: "onDemand",
    });

    const shortest = screen.getByLabelText("Shortest activity shown") as HTMLSelectElement;
    expect([...shortest.options].map((option) => option.textContent)).toEqual([
      "30 sec",
      "1 min",
      "2 min",
      "5 min",
    ]);
    expect(shortest.value).toBe("60");
    fireEvent.change(shortest, { target: { value: "120" } });
    await waitFor(() => expect(settings.shortestActivitySeconds).toBe(120));

    const idle = screen.getByLabelText("Pause when idle") as HTMLSelectElement;
    expect([...idle.options].map((option) => option.textContent)).toEqual([
      "5 min",
      "10 min",
      "15 min",
    ]);
    fireEvent.change(idle, { target: { value: "15" } });
    await waitFor(() => expect(settings.idlePauseMinutes).toBe(15));

    const keep = screen.getByLabelText("Keep for") as HTMLSelectElement;
    expect([...keep.options].map((option) => option.textContent)).toEqual([
      "7 days",
      "30 days",
      "90 days",
    ]);
    fireEvent.change(keep, { target: { value: "90" } });
    await waitFor(() => expect(settings.retentionDays).toBe(90));

    fireEvent.click(within(modeGroup).getByRole("button", { name: "Automatic" }));
    await waitFor(() => expect(screen.queryByLabelText("Shortcut")).toBeNull());
    expect(settings.mode).toBe("automatic");
  });

  it("edits the shortcut, shows validation errors and reverts on Escape", async () => {
    settings.mode = "onDemand";
    renderTracking();
    const input = (await screen.findByLabelText("Shortcut")) as HTMLInputElement;
    expect(input.value).toBe("⌥⌘T");

    fireEvent.change(input, { target: { value: "Ctrl+Shift+K" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(settings.shortcut).toBe("Ctrl+Shift+K"));
    expect(input.value).toBe("Ctrl+Shift+K");

    fireEvent.change(input, { target: { value: "bad" } });
    fireEvent.blur(input);
    expect(
      await screen.findByText("Use one key with modifiers, like ⌥⌘T"),
    ).toBeTruthy();
    expect(settings.shortcut).toBe("Ctrl+Shift+K");

    fireEvent.change(input, { target: { value: "⌘⌥Y" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(input.value).toBe("Ctrl+Shift+K");
  });

  it("shows Accessibility state and requests permission from Allow", async () => {
    status.accessibility = "notAllowed";
    renderTracking();
    await screen.findByText("Not allowed");
    expect(screen.getByText("Accessibility")).toBeTruthy();
    expect(screen.getByText("Window titles")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Allow" }));
    await waitFor(() => expect(screen.getByText("Allowed")).toBeTruthy());
    expect(mocks.requestActivityPermission).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
  });

  it("shows a distinct idle-pause unavailable state", async () => {
    status = { ...status, idlePause: "unavailable" };
    const { unmount } = renderTracking();
    expect(await screen.findByText("Unavailable")).toBeTruthy();
    expect((screen.getByLabelText("Pause when idle") as HTMLSelectElement).disabled).toBe(true);
    unmount();
    status = { ...status, idlePause: "transientError" };
    renderTracking();
    expect(await screen.findByText("Temporarily unavailable")).toBeTruthy();
    expect((screen.getByLabelText("Pause when idle") as HTMLSelectElement).disabled).toBe(false);
  });

  it("hides Allow when titles are allowed and shows unsupported plainly", async () => {
    const first = renderTracking();
    await screen.findByRole("group", { name: "Tracking mode" });
    expect(screen.getByText("Allowed")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
    first.unmount();

    status.accessibility = "unsupported";
    status.supported = false;
    renderTracking();
    await screen.findByText("Not supported yet");
    expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
  });
});

describe("Settings › Timesheet › Apps and sites", () => {
  it("shows Ignore these and Only these lists separately", async () => {
    renderRules();
    await screen.findByText("Spotify");
    expect(screen.getByText("com.spotify.client")).toBeTruthy();
    expect(screen.getByText("title: Private")).toBeTruthy();
    const group = screen.getByRole("group", { name: "Rule list" });
    fireEvent.click(within(group).getByRole("button", { name: "Only these" }));
    expect(screen.queryByText("Spotify")).toBeNull();
    expect(screen.getByText("No rules")).toBeTruthy();
  });

  it("adds a title rule from the form and offers recent apps for app rules", async () => {
    renderRules();
    await screen.findByText("Spotify");
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    const form = document.querySelector("form.ts-rule-form") as HTMLElement;
    expect(form).toBeTruthy();

    // Recent apps appear and fill name and bundle id.
    fireEvent.click(within(form).getByRole("button", { name: "Chrome" }));
    expect((within(form).getByLabelText("Rule name") as HTMLInputElement).value).toBe("Chrome");
    expect((within(form).getByLabelText("Bundle id") as HTMLInputElement).value).toBe(
      "com.google.Chrome",
    );

    // Switch to a window-title rule.
    fireEvent.change(within(form).getByLabelText("Rule kind"), {
      target: { value: "title" },
    });
    expect(within(form).queryByLabelText("Bundle id")).toBeNull();
    expect((within(form).getByLabelText("Title contains") as HTMLInputElement).value).toBe("");
    fireEvent.change(within(form).getByLabelText("Rule name"), {
      target: { value: "Private windows" },
    });
    fireEvent.change(within(form).getByLabelText("Title contains"), {
      target: { value: "Incognito" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Add rule" }));
    await waitFor(() =>
      expect(mocks.addActivityRule).toHaveBeenCalledWith({
        list: "ignore",
        kind: "title",
        name: "Private windows",
        value: "Incognito",
      }),
    );
    expect(await screen.findByText("title: Incognito")).toBeTruthy();
    expect(document.querySelector("form.ts-rule-form")).toBeNull();

    // Validation error stays in the form.
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    const emptyForm = document.querySelector("form.ts-rule-form") as HTMLElement;
    fireEvent.click(within(emptyForm).getByRole("button", { name: "Add rule" }));
    expect(await within(emptyForm).findByText("Give the rule a name")).toBeTruthy();
  });

  it("adds a site rule from recent site suggestions and shows its domain", async () => {
    renderRules();
    await screen.findByText("Spotify");
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    const form = document.querySelector("form.ts-rule-form") as HTMLElement;
    fireEvent.change(within(form).getByLabelText("Rule kind"), {
      target: { value: "site" },
    });
    expect(within(form).queryByLabelText("Bundle id")).toBeNull();
    // Recent sites appear as chips and fill name and domain.
    fireEvent.click(within(form).getByRole("button", { name: "docs.halden.example" }));
    expect((within(form).getByLabelText("Rule name") as HTMLInputElement).value).toBe(
      "docs.halden.example",
    );
    expect((within(form).getByLabelText("Domain") as HTMLInputElement).value).toBe(
      "docs.halden.example",
    );
    fireEvent.click(within(form).getByRole("button", { name: "Add rule" }));
    await waitFor(() =>
      expect(mocks.addActivityRule).toHaveBeenCalledWith({
        list: "ignore",
        kind: "site",
        name: "docs.halden.example",
        value: "docs.halden.example",
      }),
    );
    expect((await screen.findAllByText("docs.halden.example")).length).toBeGreaterThan(0);
    expect(document.querySelector("form.ts-rule-form")).toBeNull();
  });

  it("removes a rule with Undo restoring it", async () => {
    renderRules();
    await screen.findByText("Spotify");
    const spotifyRow = screen.getByText("Spotify").closest("tr") as HTMLElement;
    fireEvent.click(within(spotifyRow).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(screen.queryByText("Spotify")).toBeNull());
    expect(mocks.removeActivityRule).toHaveBeenCalledWith(1);
    expect(await screen.findByText("Rule removed")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(mocks.addActivityRule).toHaveBeenCalled());
    expect(mocks.addActivityRule).toHaveBeenCalledWith({
      list: "ignore",
      kind: "app",
      name: "Spotify",
      value: "com.spotify.client",
    });
    expect(await screen.findByText("Spotify")).toBeTruthy();
  });
});
