import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { InstalledBrowserInfo, TrackingSettings } from "../bindings";

const mocks = vi.hoisted(() => ({
  trackingSettings: vi.fn(),
  saveTrackingSettings: vi.fn(),
  setDisabledBrowsers: vi.fn(),
  setReadBrowserSites: vi.fn(),
  setReadChromiumHistory: vi.fn(),
  installedBrowsers: vi.fn(),
  appInfo: vi.fn(),
}));

vi.mock("../bindings", () => ({
  commands: {
    trackingSettings: mocks.trackingSettings,
    saveTrackingSettings: mocks.saveTrackingSettings,
    setDisabledBrowsers: mocks.setDisabledBrowsers,
    setReadBrowserSites: mocks.setReadBrowserSites,
    setReadChromiumHistory: mocks.setReadChromiumHistory,
    installedBrowsers: mocks.installedBrowsers,
    appInfo: mocks.appInfo,
  },
  events: {},
}));

import { ToastHost } from "../shell/Toast";
import {
  BrowsersBlock,
  TrackingSettingsBlock,
  TrackingSettingsProvider,
} from "./TrackingSettings";

let settings: TrackingSettings;
let browsers: InstalledBrowserInfo[];
let nextSaveError: string | null;

const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

beforeEach(() => {
  vi.clearAllMocks();
  nextSaveError = null;
  settings = {
    mode: "automatic",
    shortcut: "⌥⌘T",
    idlePauseMinutes: 5,
    retentionDays: 30,
    shortestActivitySeconds: 60,
    disabledBrowsers: [],
    readBrowserSites: false,
    readChromiumHistory: false,
  };
  browsers = [
    {
      appId: "com.apple.Safari",
      name: "Safari",
      kind: "safari",
      icon: "data:image/png;base64,iVBORw0KGgo=",
      capability: "sites",
      needsRestart: false,
    },
    {
      appId: "org.mozilla.firefox",
      name: "Firefox",
      kind: "firefox",
      icon: null,
      capability: "sites",
      needsRestart: false,
    },
    {
      appId: "org.ladybird.Ladybird",
      name: "Ladybird",
      kind: "ladybird",
      icon: null,
      capability: "titlesOnly",
      needsRestart: false,
    },
  ];
  mocks.trackingSettings.mockImplementation(() =>
    Promise.resolve({ status: "ok", data: clone(settings) }),
  );
  mocks.saveTrackingSettings.mockImplementation((next: TrackingSettings) => {
    if (nextSaveError) {
      return Promise.resolve({
        status: "error",
        error: { kind: "storage", message: nextSaveError },
      });
    }
    settings = { ...next, disabledBrowsers: next.disabledBrowsers ?? [] };
    return Promise.resolve({ status: "ok", data: clone(settings) });
  });
  mocks.setDisabledBrowsers.mockImplementation((browsers: string[]) => {
    if (nextSaveError) {
      return Promise.resolve({
        status: "error",
        error: { kind: "storage", message: nextSaveError },
      });
    }
    settings = { ...settings, disabledBrowsers: browsers };
    return Promise.resolve({ status: "ok", data: clone(settings) });
  });
  mocks.setReadBrowserSites.mockImplementation((enabled: boolean) => {
    if (nextSaveError) {
      return Promise.resolve({
        status: "error",
        error: { kind: "storage", message: nextSaveError },
      });
    }
    settings = { ...settings, readBrowserSites: enabled };
    return Promise.resolve({ status: "ok", data: clone(settings) });
  });
  mocks.setReadChromiumHistory.mockImplementation((enabled: boolean) => {
    if (nextSaveError) {
      return Promise.resolve({
        status: "error",
        error: { kind: "storage", message: nextSaveError },
      });
    }
    settings = { ...settings, readChromiumHistory: enabled };
    return Promise.resolve({ status: "ok", data: clone(settings) });
  });
  mocks.installedBrowsers.mockImplementation(() =>
    Promise.resolve({ status: "ok", data: clone(browsers) }),
  );
  mocks.appInfo.mockResolvedValue({
    status: "ok",
    data: { version: "0.1.0", platform: "macos" },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

function renderBlock() {
  return render(
    <ToastHost>
      <BrowsersBlock />
    </ToastHost>,
  );
}

describe("Settings › Tracking › Browsers", () => {
  it("loads installed browsers sorted by name with icons, fallback globe, tags and switches", async () => {
    renderBlock();
    await screen.findByText("Safari");
    expect(screen.getByRole("heading", { name: "Browsers" })).toBeTruthy();
    const rows = [...document.querySelectorAll(".ts-browser-row")];
    expect(rows.map((row) => row.querySelector(".ts-browser-name")?.textContent)).toEqual([
      "Firefox",
      "Ladybird",
      "Safari",
    ]);

    const safari = screen.getByText("Safari").closest("tr") as HTMLElement;
    expect(safari.querySelector("img")?.getAttribute("src")).toContain("data:image/png;base64,");
    expect(within(safari).getByText("Sites")).toBeTruthy();
    expect(within(safari).getByRole("switch", { name: "Track Safari" })).toBeTruthy();

    const ladybird = screen.getByText("Ladybird").closest("tr") as HTMLElement;
    expect(ladybird.querySelector("img")).toBeNull();
    expect(ladybird.querySelector(".ico")).toBeTruthy();
    expect(within(ladybird).getByText("Titles only")).toBeTruthy();
    // Each tag explains itself on hover.
    expect(within(ladybird).getByText("Titles only").getAttribute("title")).toContain("window title only");
    expect(within(safari).getByText("Sites").getAttribute("title")).toContain("page address");
    expect(within(ladybird).getByRole("switch", { name: "Track Ladybird" })).toBeTruthy();

    const firefox = screen.getByText("Firefox").closest("tr") as HTMLElement;
    expect(within(firefox).getByText("Sites")).toBeTruthy();
    expect(within(firefox).getByRole("switch", { name: "Track Firefox" })).toBeTruthy();
    expect(mocks.installedBrowsers).toHaveBeenCalledWith(false);
    expect(screen.getByRole("button", { name: "Rescan" })).toBeTruthy();
  });

  it("saves a browser switch, re-enables it, and reverts when saving fails", async () => {
    renderBlock();
    const toggle = (await screen.findByRole("switch", { name: "Track Safari" })) as HTMLInputElement;
    expect(toggle.checked).toBe(true);

    fireEvent.click(toggle);
    await waitFor(() => expect(mocks.setDisabledBrowsers).toHaveBeenLastCalledWith(["com.apple.Safari"]));
    await waitFor(() => expect(toggle.checked).toBe(false));
    expect(settings.disabledBrowsers).toEqual(["com.apple.Safari"]);

    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.checked).toBe(true));
    expect(mocks.setDisabledBrowsers).toHaveBeenLastCalledWith([]);
    expect(settings.disabledBrowsers).toEqual([]);

    nextSaveError = "could not save settings";
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.checked).toBe(true));
    expect(await screen.findByText("could not save settings")).toBeTruthy();
  });

  it("queues a quick double toggle without losing the second change", async () => {
    renderBlock();
    const toggle = (await screen.findByRole("switch", { name: "Track Safari" })) as HTMLInputElement;
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    await waitFor(() => expect(mocks.setDisabledBrowsers).toHaveBeenCalledTimes(2));
    expect(mocks.setDisabledBrowsers.mock.calls[0]?.[0]).toEqual(["com.apple.Safari"]);
    expect(mocks.setDisabledBrowsers.mock.calls[1]?.[0]).toEqual([]);
    await waitFor(() => expect(toggle.checked).toBe(true));
    expect(settings.disabledBrowsers).toEqual([]);
  });

  it("mounts with Tracking and Browsers sharing one settings state across saves", async () => {
    render(
      <ToastHost>
        <TrackingSettingsProvider>
          <TrackingSettingsBlock />
          <BrowsersBlock />
        </TrackingSettingsProvider>
      </ToastHost>,
    );
    const safari = (await screen.findByRole("switch", { name: "Track Safari" })) as HTMLInputElement;
    fireEvent.click(safari);
    await waitFor(() => expect(safari.checked).toBe(false));

    const idle = screen.getByLabelText("Pause when idle") as HTMLSelectElement;
    fireEvent.change(idle, { target: { value: "15" } });
    await waitFor(() => expect(settings.idlePauseMinutes).toBe(15));
    expect(settings.disabledBrowsers).toEqual(["com.apple.Safari"]);
    expect(mocks.saveTrackingSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({ idlePauseMinutes: 15, disabledBrowsers: ["com.apple.Safari"] }),
    );
    await waitFor(() => expect(safari.checked).toBe(false));

    const modeGroup = screen.getByRole("group", { name: "Tracking mode" });
    fireEvent.click(within(modeGroup).getByRole("button", { name: "Off" }));
    await waitFor(() => expect(settings.mode).toBe("off"));
    const firefox = screen.getByRole("switch", { name: "Track Firefox" }) as HTMLInputElement;
    fireEvent.click(firefox);
    await waitFor(() => expect(settings.disabledBrowsers).toEqual(["com.apple.Safari", "org.mozilla.firefox"]));
    expect(settings.mode).toBe("off");
    expect(settings.idlePauseMinutes).toBe(15);
    expect(mocks.setDisabledBrowsers).toHaveBeenLastCalledWith([
      "com.apple.Safari",
      "org.mozilla.firefox",
    ]);
  });

  it("shows a spinner inside Rescan and a Nothing new toast when nothing changed", async () => {
    renderBlock();
    await screen.findByText("Safari");
    let resolveRescan: (value: unknown) => void = () => {};
    const pending = new Promise((resolve) => {
      resolveRescan = resolve;
    });
    mocks.installedBrowsers.mockImplementationOnce(() => pending);
    const rescanButton = screen.getByRole("button", { name: "Rescan" });
    fireEvent.click(rescanButton);
    await waitFor(() => expect(rescanButton.getAttribute("aria-busy")).toBe("true"));
    expect(rescanButton.querySelector(".spin")).toBeTruthy();
    expect(rescanButton.textContent).toContain("Rescan");
    expect(mocks.installedBrowsers).toHaveBeenLastCalledWith(true);

    resolveRescan({ status: "ok", data: clone(browsers) });
    await waitFor(() => expect(rescanButton.getAttribute("aria-busy")).toBeNull());
    expect(rescanButton.querySelector(".spin")).toBeNull();
    expect(await screen.findByText("Nothing new")).toBeTruthy();
  });

  it("updates the list after a rescan finds a new browser", async () => {
    renderBlock();
    await screen.findByText("Safari");
    const added: InstalledBrowserInfo = {
      appId: "net.imput.helium",
      name: "Helium",
      kind: "chromium",
      icon: null,
      capability: "sites",
      needsRestart: false,
    };
    mocks.installedBrowsers.mockImplementationOnce(() =>
      Promise.resolve({ status: "ok", data: clone([...browsers, added]) }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Rescan" }));
    expect(await screen.findByText("Helium")).toBeTruthy();
    expect(screen.queryByText("Nothing new")).toBeNull();
  });

  it("disables Rescan while a browser switch save is in flight", async () => {
    renderBlock();
    const toggle = (await screen.findByRole("switch", { name: "Track Safari" })) as HTMLInputElement;
    let resolveSave: (value: unknown) => void = () => {};
    mocks.setDisabledBrowsers.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSave = resolve;
        }),
    );
    fireEvent.click(toggle);
    const rescan = screen.getByRole("button", { name: "Rescan" }) as HTMLButtonElement;
    await waitFor(() => expect(rescan.disabled).toBe(true));
    resolveSave({
      status: "ok",
      data: clone({ ...settings, disabledBrowsers: ["com.apple.Safari"] }),
    });
    await waitFor(() => expect(rescan.disabled).toBe(false));
  });

  it("treats a rescan with changed names or icons as new", async () => {
    renderBlock();
    await screen.findByText("Safari");
    mocks.installedBrowsers.mockImplementationOnce(() =>
      Promise.resolve({
        status: "ok",
        data: clone(
          browsers.map((browser) =>
            browser.appId === "com.apple.Safari"
              ? { ...browser, name: "Safari 2", icon: null }
              : browser,
          ),
        ),
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Rescan" }));
    expect(await screen.findByText("Safari 2")).toBeTruthy();
    expect(screen.queryByText("Nothing new")).toBeNull();
  });

  it("keeps a disabled browser that is not installed and lets it be cleared", async () => {
    settings.disabledBrowsers = ["com.example.Gone", "com.apple.Safari"];
    renderBlock();
    await screen.findByText("com.example.Gone");
    const gone = screen.getByText("com.example.Gone").closest("tr") as HTMLElement;
    expect(within(gone).getByText("Not installed")).toBeTruthy();
    expect(gone.querySelector("img")).toBeNull();
    expect(gone.querySelector(".ico")).toBeTruthy();
    const goneSwitch = within(gone).getByRole("switch", {
      name: "Track com.example.Gone",
    }) as HTMLInputElement;
    expect(goneSwitch.checked).toBe(false);

    const safari = screen.getByText("Safari").closest("tr") as HTMLElement;
    const safariSwitch = within(safari).getByRole("switch", { name: "Track Safari" }) as HTMLInputElement;
    expect(safariSwitch.checked).toBe(false);
    expect(within(safari).queryByText("Not installed")).toBeNull();

    fireEvent.click(goneSwitch);
    await waitFor(() => expect(mocks.setDisabledBrowsers).toHaveBeenLastCalledWith(["com.apple.Safari"]));
    await waitFor(() => expect(screen.queryByText("com.example.Gone")).toBeNull());
  });

  it("shows skeleton rows while browsers load, then replaces them with the list", async () => {
    let resolveBrowsers: (value: unknown) => void = () => {};
    const pending = new Promise((resolve) => {
      resolveBrowsers = resolve;
    });
    mocks.installedBrowsers.mockImplementationOnce(() => pending);
    renderBlock();
    const box = document.querySelector(".ts-browsers-box") as HTMLElement;
    expect(box.getAttribute("aria-busy")).toBe("true");
    expect(screen.getByRole("table", { name: "Loading browsers" })).toBeTruthy();
    expect(document.querySelectorAll(".ts-browser-skel-row")).toHaveLength(6);
    expect(screen.queryByText("Safari")).toBeNull();

    resolveBrowsers({ status: "ok", data: clone(browsers) });
    await waitFor(() => expect(document.querySelectorAll(".ts-browser-skel-row")).toHaveLength(0));
    expect(box.getAttribute("aria-busy")).toBeNull();
    expect(screen.getByRole("table", { name: "Browsers" })).toBeTruthy();
    expect(screen.getByText("Safari")).toBeTruthy();
  });

  it("shows an error with Retry when loading settings fails while the browser list loads", async () => {
    mocks.trackingSettings.mockImplementationOnce(() =>
      Promise.resolve({
        status: "error",
        error: { kind: "storage", message: "could not load settings" },
      }),
    );
    renderBlock();
    expect(await screen.findByText("Safari")).toBeTruthy();
    expect(await screen.findByText("could not load settings")).toBeTruthy();
    const retry = screen.getByRole("button", { name: "Retry" });
    const toggle = screen.getByRole("switch", { name: "Track Safari" }) as HTMLInputElement;
    expect(toggle.disabled).toBe(true);

    fireEvent.click(retry);
    await waitFor(() => expect(mocks.trackingSettings).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(toggle.disabled).toBe(false));
    expect(toggle.checked).toBe(true);
    expect(screen.queryByText("could not load settings")).toBeNull();
  });

  it("shows an empty state when no browsers are found", async () => {
    browsers = [];
    renderBlock();
    expect(await screen.findByText("No browsers found")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Rescan" })).toBeTruthy();
  });

  it("shows Read sites in browsers only on Linux and saves it granularly", async () => {
    mocks.appInfo.mockResolvedValue({ status: "ok", data: { version: "0.1.0", platform: "linux" } });
    browsers = [
      {
        appId: "com.google.Chrome",
        name: "Google Chrome",
        kind: "chromium",
        icon: null,
        capability: "titlesOnly",
        needsRestart: false,
      },
      {
        appId: "org.mozilla.firefox",
        name: "Firefox",
        kind: "firefox",
        icon: null,
        capability: "titlesOnly",
        needsRestart: false,
      },
      {
        appId: "com.kagi.OrionGtk",
        name: "Orion",
        kind: "webKit",
        icon: null,
        capability: "titlesOnly",
        needsRestart: false,
      },
    ];
    mocks.installedBrowsers.mockImplementation(() =>
      Promise.resolve({
        status: "ok",
        data: clone(
          browsers.map((browser) => ({
            ...browser,
            capability:
              (settings.readBrowserSites && browser.kind === "firefox") ||
              (settings.readChromiumHistory && browser.kind === "chromium")
                ? "sites"
                : "titlesOnly",
          })),
        ),
      }),
    );
    renderBlock();
    const toggle = (await screen.findByRole("switch", {
      name: "Read sites in Firefox and Zen",
    })) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    expect(screen.getByText("Read sites in Firefox and Zen")).toBeTruthy();
    expect(
      screen.getByText(
        /Quay turns on your desktop's accessibility support while tracking, which other apps may also use\./,
      ),
    ).toBeTruthy();
    expect(screen.getByText("Restart Firefox or Zen after switching this on.")).toBeTruthy();

    const chromeRow = screen.getByText("Google Chrome").closest("tr") as HTMLElement;
    expect(within(chromeRow).getByText("Titles only").getAttribute("title")).toContain(
      "Turn on Read sites in Chrome and other Chromium browsers",
    );
    const firefoxRow = screen.getByText("Firefox").closest("tr") as HTMLElement;
    expect(within(firefoxRow).getByText("Titles only").getAttribute("title")).toContain(
      "Turn on Read sites in Firefox and Zen",
    );

    fireEvent.click(toggle);
    await waitFor(() => expect(mocks.setReadBrowserSites).toHaveBeenCalledWith(true));
    await waitFor(() => expect(toggle.checked).toBe(true));
    await waitFor(() =>
      expect(within(firefoxRow).getByText("Sites").getAttribute("title")).toContain(
        "accessibility support",
      ),
    );
    // Chromium follows its own switch.
    expect(within(chromeRow).getByText("Titles only")).toBeTruthy();
    const history = screen.getByRole("switch", {
      name: "Read sites in Chrome and other Chromium browsers",
    }) as HTMLInputElement;
    expect(history.checked).toBe(false);
    fireEvent.click(history);
    await waitFor(() => expect(mocks.setReadChromiumHistory).toHaveBeenCalledWith(true));
    await waitFor(() =>
      expect(within(chromeRow).getByText("Sites").getAttribute("title")).toContain("own history"),
    );
    expect(history.checked).toBe(true);
    expect(toggle.checked).toBe(true);
    const orionRow = screen.getByText("Orion").closest("tr") as HTMLElement;
    expect(within(orionRow).getByText("Titles only")).toBeTruthy();
    await waitFor(() => expect(mocks.installedBrowsers).toHaveBeenLastCalledWith(false));
  });

  it("hides Read sites in browsers on macOS and reverts a failed Linux save", async () => {
    renderBlock();
    await screen.findByText("Safari");
    expect(screen.queryByLabelText("Read sites in Firefox and Zen")).toBeNull();

    cleanup();
    mocks.appInfo.mockResolvedValue({ status: "ok", data: { version: "0.1.0", platform: "linux" } });
    nextSaveError = "could not save";
    renderBlock();
    const toggle = (await screen.findByRole("switch", {
      name: "Read sites in Firefox and Zen",
    })) as HTMLInputElement;
    fireEvent.click(toggle);
    await waitFor(() => expect(mocks.setReadBrowserSites).toHaveBeenCalledWith(true));
    await waitFor(() => expect(toggle.checked).toBe(false));
    expect(await screen.findByText("could not save")).toBeTruthy();
    expect(settings.readBrowserSites).toBe(false);
  });

  it("shows a loading state until the platform is known, then the Linux control", async () => {
    let resolvePlatform: (value: unknown) => void = () => {};
    const pending = new Promise((resolve) => {
      resolvePlatform = resolve;
    });
    mocks.appInfo.mockImplementationOnce(() => pending);
    renderBlock();
    expect(document.querySelector(".ts-read-sites-loading")?.getAttribute("aria-busy")).toBe("true");
    expect(screen.queryByLabelText("Read sites in Firefox and Zen")).toBeNull();
    resolvePlatform({ status: "ok", data: { version: "0.1.0", platform: "linux" } });
    const toggle = await screen.findByRole("switch", { name: "Read sites in Firefox and Zen" });
    expect(toggle).toBeTruthy();
    expect(document.querySelector(".ts-read-sites-loading")).toBeNull();
  });

  it("shows Restart to read sites only for Firefox, never Chromium", async () => {
    mocks.appInfo.mockResolvedValue({ status: "ok", data: { version: "0.1.0", platform: "linux" } });
    settings.readBrowserSites = true;
    browsers = [
      {
        appId: "google-chrome",
        name: "Google Chrome",
        kind: "chromium",
        icon: null,
        capability: "titlesOnly",
        needsRestart: true,
      },
      {
        appId: "firefox",
        name: "Firefox",
        kind: "firefox",
        icon: null,
        capability: "sites",
        needsRestart: true,
      },
      {
        appId: "app.zen_browser.zen",
        name: "Zen",
        kind: "firefox",
        icon: null,
        capability: "sites",
        needsRestart: false,
      },
    ];
    renderBlock();
    const chromeRow = (await screen.findByText("Google Chrome")).closest("tr") as HTMLElement;
    expect(within(chromeRow).getByText("Titles only")).toBeTruthy();
    expect(within(chromeRow).queryByText("Restart to read sites")).toBeNull();
    const firefoxRow = screen.getByText("Firefox").closest("tr") as HTMLElement;
    const restart = within(firefoxRow).getByText("Restart to read sites");
    expect(restart.getAttribute("title")).toContain("Restart it to read the page address");
    const zenRow = screen.getByText("Zen").closest("tr") as HTMLElement;
    expect(within(zenRow).getByText("Sites")).toBeTruthy();
  });
});
