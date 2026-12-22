import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { Connection, TempoConnection } from "../bindings";

const mocks = vi.hoisted(() => ({
  disconnectJira: vi.fn(),
  tempoConnection: vi.fn(),
  connectTempo: vi.fn(),
  disconnectTempo: vi.fn(),
  tempoDailyTarget: vi.fn(),
  setTempoDailyTarget: vi.fn(),
  spaces: vi.fn(),
  githubConnection: vi.fn(),
  connectGithub: vi.fn(),
  disconnectGithub: vi.fn(),
  calendarConnection: vi.fn(),
  connectCalendar: vi.fn(),
  disconnectCalendar: vi.fn(),
  googleConnection: vi.fn(),
  googleClientId: vi.fn(),
  setGoogleClientId: vi.fn(),
  googleSignIn: vi.fn(),
  cancelGoogleSignIn: vi.fn(),
  disconnectGoogle: vi.fn(),
  dashboards: vi.fn(),
  saveDashboards: vi.fn(),
  listenCache: vi.fn(),
  uiState: vi.fn(),
  setUiState: vi.fn(),
  uiStore: new Map<string, unknown>(),
}));

vi.mock("../bindings", () => ({
  TEMPO_DAILY_TARGET_DEFAULT: 27000,
  commands: {
    disconnectJira: mocks.disconnectJira,
    tempoConnection: mocks.tempoConnection,
    connectTempo: mocks.connectTempo,
    disconnectTempo: mocks.disconnectTempo,
    tempoDailyTarget: mocks.tempoDailyTarget,
    setTempoDailyTarget: mocks.setTempoDailyTarget,
    spaces: mocks.spaces,
    githubConnection: mocks.githubConnection,
    connectGithub: mocks.connectGithub,
    disconnectGithub: mocks.disconnectGithub,
    calendarConnection: mocks.calendarConnection,
    connectCalendar: mocks.connectCalendar,
    disconnectCalendar: mocks.disconnectCalendar,
    googleConnection: mocks.googleConnection,
    googleClientId: mocks.googleClientId,
    setGoogleClientId: mocks.setGoogleClientId,
    googleSignIn: mocks.googleSignIn,
    cancelGoogleSignIn: mocks.cancelGoogleSignIn,
    disconnectGoogle: mocks.disconnectGoogle,
    dashboards: mocks.dashboards,
    saveDashboards: mocks.saveDashboards,
    uiState: mocks.uiState,
    setUiState: mocks.setUiState,
  },
  events: {
    cacheChanged: { listen: mocks.listenCache },
  },
}));

import { resetUiStateStoreForTests } from "../data/hooks";
import type { SettingsSection } from "./sections";
import { requestSettingsFocus, resetSettingsFocusForTests } from "./focus";
import { SettingsView } from "./SettingsView";

const jira: Connection = {
  site: "https://halden.atlassian.net/",
  email: "sam@halden.example",
  accountId: "acct-sam",
  displayName: "Sam Okafor",
  timeZone: "Europe/London",
};

const tempo: TempoConnection = {
  baseUrl: "https://api.tempo.io/4",
  lastSynced: null,
  lastError: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  resetUiStateStoreForTests();
  resetSettingsFocusForTests();
  mocks.uiStore.clear();
  mocks.listenCache.mockResolvedValue(() => {});
  mocks.spaces.mockResolvedValue({
    status: "ok",
    data: [
      {
        space: { id: "1", key: "HAL", name: "Halden Logistics" },
        colour: "#e4572e",
        source: "logo",
        count: 3,
      },
    ],
  });
  mocks.disconnectJira.mockResolvedValue({ status: "ok", data: null });
  mocks.tempoConnection.mockResolvedValue({ status: "ok", data: null });
  mocks.githubConnection.mockResolvedValue({ status: "ok", data: null });
  mocks.calendarConnection.mockResolvedValue({ status: "ok", data: null });
  mocks.googleConnection.mockResolvedValue({ status: "ok", data: null });
  mocks.googleClientId.mockResolvedValue({ status: "ok", data: null });
  mocks.dashboards.mockResolvedValue({ status: "ok", data: [] });
  mocks.tempoDailyTarget.mockResolvedValue({ status: "ok", data: 27000 });
  mocks.connectTempo.mockResolvedValue({ status: "ok", data: tempo });
  mocks.disconnectTempo.mockResolvedValue({ status: "ok", data: null });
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

function renderView(connection: Connection | null = jira, initial: SettingsSection = "accounts") {
  const onSection = vi.fn();
  function Harness() {
    const [section, setSection] = useState<SettingsSection>(initial);
    return (
      <SettingsView
        connection={connection}
        onDisconnected={vi.fn()}
        section={section}
        onSection={(next) => {
          onSection(next);
          setSection(next);
        }}
      />
    );
  }
  const result = render(<Harness />);
  return { ...result, onSection };
}

function tempoRow(): HTMLElement {
  const node = screen.getByText("Tempo").closest<HTMLElement>(".opt");
  if (!node) throw new Error("Tempo row not found");
  return node;
}

function tempoConnectButton(): HTMLElement {
  return within(tempoRow()).getByRole("button", { name: "Connect" });
}

describe("Settings Tempo row", () => {
  it("reserves the row while the connection is pending", () => {
    mocks.tempoConnection.mockReturnValue(new Promise(() => {}));
    const { container } = renderView();
    const pending = container.querySelector(".opt.tempo-loading");
    expect(pending).not.toBeNull();
    expect(pending?.getAttribute("aria-busy")).toBe("true");
    expect(pending?.textContent).toBe("");
  });

  it("connects in place with a spinner and then shows Connected and target", async () => {
    let resolveConnect: (value: { status: "ok"; data: TempoConnection }) => void = () => {};
    mocks.connectTempo.mockReturnValue(
      new Promise((resolve) => {
        resolveConnect = resolve;
      }),
    );
    const { container } = renderView();
    await waitFor(() => tempoConnectButton());
    fireEvent.click(tempoConnectButton());

    const input = screen.getByLabelText("API token") as HTMLInputElement;
    expect(input.type).toBe("password");
    expect(input.getAttribute("autocomplete")).toBe("off");
    expect(input.getAttribute("autocapitalize")).toBe("off");
    expect(input.getAttribute("autocorrect")).toBe("off");
    expect(input.getAttribute("spellcheck")).toBe("false");
    expect(screen.getByText("Create one in Tempo › Settings › API integration")).toBeTruthy();
    fireEvent.change(input, { target: { value: " secret-token " } });

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(mocks.connectTempo).toHaveBeenCalledWith(" secret-token ");
    const save = screen.getByRole("button", { name: /Save/ });
    expect(save.getAttribute("aria-busy")).toBe("true");
    expect(save.className).toBe("btn primary sm");
    expect(container.querySelector(".btn.primary.sm .spin")).not.toBeNull();

    await act(async () => {
      resolveConnect({ status: "ok", data: tempo });
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.queryByLabelText("API token")).toBeNull());
    const row = tempoRow();
    const tag = within(row).getByText("Connected");
    expect(tag.className).toBe("tag ok");
    expect(within(row).getByText("Not synced yet")).toBeTruthy();
    expect(screen.queryByLabelText("Daily target")).toBeNull();
    expect(screen.getByRole("link", { name: "Timesheet settings" })).toBeTruthy();
  });

  it("shows the backend error inline and keeps the form open", async () => {
    mocks.connectTempo.mockResolvedValue({
      status: "error",
      error: { kind: "auth", message: "Tempo rejected that token" },
    });
    renderView();
    await waitFor(() => tempoConnectButton());
    fireEvent.click(tempoConnectButton());
    fireEvent.change(screen.getByLabelText("API token"), { target: { value: "bad" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    const error = await screen.findByRole("alert");
    expect(error.textContent).toBe("Tempo rejected that token");
    expect(error.className).toContain("tag danger");
    expect(screen.getByLabelText("API token")).toBeTruthy();
  });

  it("submits on Enter and cancels on Escape", async () => {
    mocks.connectTempo.mockResolvedValue({
      status: "error",
      error: { kind: "auth", message: "Tempo rejected that token" },
    });
    renderView();
    await waitFor(() => tempoConnectButton());
    fireEvent.click(tempoConnectButton());
    const input = screen.getByLabelText("API token");
    fireEvent.change(input, { target: { value: "bad" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(mocks.connectTempo).toHaveBeenCalledWith("bad"));
    await screen.findByRole("alert");

    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByLabelText("API token")).toBeNull();
    expect(tempoConnectButton()).toBeTruthy();
  });

  it("shows synced relative time when connected", async () => {
    const now = 1_800_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    mocks.tempoConnection.mockResolvedValue({
      status: "ok",
      data: { ...tempo, lastSynced: now - 3 * 60_000 },
    });
    renderView();
    await waitFor(() => {
      const synced = screen.getByText("Synced 3m ago");
      expect(synced.className).toContain("muted");
    });
  });

  it("disconnects in place after Change and Cancel", async () => {
    mocks.tempoConnection.mockResolvedValue({ status: "ok", data: tempo });
    renderView();
    await waitFor(() => expect(tempoRow().textContent).toContain("Connected"));

    fireEvent.click(within(tempoRow()).getByRole("button", { name: "Change" }));
    expect(mocks.disconnectTempo).not.toHaveBeenCalled();
    expect(within(tempoRow()).getByRole("button", { name: "Disconnect" })).toBeTruthy();
    fireEvent.click(within(tempoRow()).getByRole("button", { name: "Cancel" }));
    expect(within(tempoRow()).getByRole("button", { name: "Change" })).toBeTruthy();
    expect(mocks.disconnectTempo).not.toHaveBeenCalled();

    fireEvent.click(within(tempoRow()).getByRole("button", { name: "Change" }));
    fireEvent.click(within(tempoRow()).getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(mocks.disconnectTempo).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(tempoConnectButton()).toBeTruthy());
    expect(screen.queryByLabelText("Daily target")).toBeNull();
    expect(mocks.tempoDailyTarget).not.toHaveBeenCalled();
  });

  it("hides the Tempo row when Jira is not connected", () => {
    renderView(null);
    expect(screen.queryByText("Tempo")).toBeNull();
    expect(mocks.tempoConnection).not.toHaveBeenCalled();
  });
});

describe("Settings controlled section", () => {
  it("calls onSection when an enabled link is clicked and only changes pane when the parent updates", () => {
    const onSection = vi.fn();
    const onDisconnected = vi.fn();
    const { container, rerender } = render(
      <SettingsView
        connection={jira}
        onDisconnected={onDisconnected}
        section="accounts"
        onSection={onSection}
      />,
    );
    fireEvent.click(screen.getByRole("link", { name: "Sidebar" }));
    expect(onSection).toHaveBeenCalledWith("sidebar");
    expect(container.querySelector("#accounts.pane.on")).not.toBeNull();
    expect(container.querySelector("#sidebar.pane.on")).toBeNull();

    fireEvent.click(screen.getByRole("link", { name: "Notifications" }));
    expect(onSection).toHaveBeenCalledWith("notifications");
    expect(onSection).toHaveBeenCalledTimes(2);

    rerender(
      <SettingsView
        connection={jira}
        onDisconnected={onDisconnected}
        section="sidebar"
        onSection={onSection}
      />,
    );
    expect(container.querySelector("#sidebar.pane.on")).not.toBeNull();
    expect(screen.getByRole("link", { name: "Sidebar" }).getAttribute("aria-current")).toBe("page");
  });
});

describe("Settings Sidebar", () => {
  it("enables the Sidebar section after Accounts and renders SidebarSettings", async () => {
    const { container } = renderView();
    const nav = screen.getByRole("link", { name: "Sidebar" });
    expect(nav.getAttribute("aria-disabled")).toBeNull();
    expect(nav.getAttribute("aria-current")).toBeNull();
    fireEvent.click(nav);
    expect(nav.getAttribute("aria-current")).toBe("page");
    expect(container.querySelector("#sidebar.pane.on")).not.toBeNull();
    expect(screen.getByRole("heading", { name: "Sidebar" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Spaces" })).toBeTruthy();
    expect(await screen.findByRole("checkbox", { name: "Halden Logistics" })).toBeTruthy();
    expect(container.querySelector("#accounts.pane.on")).toBeNull();
  });
});

describe("Settings › Timesheet", () => {
  it("enables the Timesheet section and renders daily target, working days and rounding", async () => {
    mocks.tempoConnection.mockResolvedValue({ status: "ok", data: tempo });
    const { container } = renderView();
    fireEvent.click(await screen.findByRole("link", { name: "Timesheet" }));
    expect(container.querySelector("#tracking.pane.on")).not.toBeNull();
    expect(screen.getByRole("heading", { name: "Timesheet" })).toBeTruthy();
    const target = (await screen.findByLabelText("Daily target")) as HTMLInputElement;
    await waitFor(() => expect(target.value).toBe("7.5"));
    expect(screen.getByRole("group", { name: "Working days" })).toBeTruthy();
    expect(screen.getByLabelText("Round to")).toBeTruthy();
  });

  it("links from Accounts to the Timesheet settings section", async () => {
    const { onSection } = renderView();
    const link = await screen.findByRole("link", { name: "Timesheet settings" });
    fireEvent.click(link);
    expect(onSection).toHaveBeenCalledWith("tracking");
  });
});

describe("Settings Tickets", () => {
  it("enables Tickets and reflects and sets the three ticket preferences", async () => {
    mocks.uiStore.set("ticketMessages", "cards");
    mocks.uiStore.set("ticketActivity", { filter: "internal", order: "oldest" });
    mocks.uiStore.set("ticketTimes", "relative");
    const { container } = renderView();
    const nav = screen.getByRole("link", { name: "Tickets" });
    expect(nav.getAttribute("aria-disabled")).toBeNull();
    expect(nav.getAttribute("aria-current")).toBeNull();
    fireEvent.click(nav);
    expect(nav.getAttribute("aria-current")).toBe("page");
    expect(container.querySelector("#tickets.pane.on")).not.toBeNull();

    const cards = screen.getByRole("button", { name: "Cards" });
    const lines = screen.getByRole("button", { name: "Lines" });
    const oldest = screen.getByRole("button", { name: "Oldest first" });
    const newest = screen.getByRole("button", { name: "Newest first" });
    const relative = screen.getByRole("button", { name: "Relative" });
    const absolute = screen.getByRole("button", { name: "Absolute" });
    await waitFor(() => expect(cards.getAttribute("aria-pressed")).toBe("true"));
    expect(lines.getAttribute("aria-pressed")).toBe("false");
    expect(oldest.getAttribute("aria-pressed")).toBe("true");
    expect(relative.getAttribute("aria-pressed")).toBe("true");
    expect(absolute.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(lines);
    expect(mocks.setUiState).toHaveBeenLastCalledWith(
      "ticketMessages",
      JSON.stringify("lines"),
    );
    expect(lines.getAttribute("aria-pressed")).toBe("true");
    expect(cards.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(newest);
    expect(mocks.setUiState).toHaveBeenLastCalledWith(
      "ticketActivity",
      JSON.stringify({ filter: "internal", order: "newest" }),
    );
    expect(mocks.uiStore.get("ticketActivity")).toEqual({ filter: "internal", order: "newest" });
    expect(newest.getAttribute("aria-pressed")).toBe("true");
    expect(oldest.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(absolute);
    expect(mocks.setUiState).toHaveBeenLastCalledWith(
      "ticketTimes",
      JSON.stringify("absolute"),
    );
    expect(absolute.getAttribute("aria-pressed")).toBe("true");
    expect(relative.getAttribute("aria-pressed")).toBe("false");
  });

  it("lists every Details sidebar field as a switch in rail order and remembers the toggles", async () => {
    const { container } = renderView(jira, "tickets");
    const block = container.querySelector<HTMLElement>("#settings-details");
    expect(block).not.toBeNull();
    expect(block?.querySelector("h3")?.textContent).toBe("Details sidebar");
    const switches = within(block as HTMLElement).getAllByRole("switch");
    expect(switches.map((control) => control.getAttribute("aria-label"))).toEqual([
      "Reporter",
      "Request type",
      "Created",
      "Updated",
      "Labels",
      "Resolution",
      "Space",
      "Components",
      "Fix versions",
      "Due date",
      "Request participants",
      "Approvers",
      "Organizations",
    ]);
    for (const control of switches) {
      await waitFor(() => expect((control as HTMLInputElement).checked).toBe(true));
    }
    fireEvent.click(within(block as HTMLElement).getByRole("switch", { name: "Labels" }));
    expect(switches[4] as HTMLInputElement).toHaveProperty("checked", false);
    expect(mocks.setUiState).toHaveBeenLastCalledWith(
      "ticketDetailsFields",
      expect.stringContaining('"labels":false'),
    );
    const stored = mocks.uiStore.get("ticketDetailsFields") as Record<string, boolean>;
    expect(stored.labels).toBe(false);
    expect(stored.resolution).toBe(true);
    expect(mocks.setUiState).toHaveBeenLastCalledWith(
      "ticketDetailsFields",
      JSON.stringify(stored),
    );
  });

  it("restores hidden Details sidebar fields from ui state", async () => {
    mocks.uiStore.set("ticketDetailsFields", { labels: false, resolution: false });
    renderView(jira, "tickets");
    await waitFor(() =>
      expect(
        (screen.getByRole("switch", { name: "Labels" }) as HTMLInputElement).checked,
      ).toBe(false),
    );
    expect(
      (screen.getByRole("switch", { name: "Resolution" }) as HTMLInputElement).checked,
    ).toBe(false);
    expect(
      (screen.getByRole("switch", { name: "Reporter" }) as HTMLInputElement).checked,
    ).toBe(true);
  });

  it("focuses and scrolls to the Details sidebar block when a ticket cog asks for it", async () => {
    const scroll = vi.fn();
    const proto = HTMLElement.prototype as HTMLElement & {
      scrollIntoView?: (options?: ScrollIntoViewOptions) => void;
    };
    const original = proto.scrollIntoView;
    proto.scrollIntoView = scroll;
    try {
      requestSettingsFocus("settings-details");
      const { container } = renderView(jira, "tickets");
      const block = container.querySelector<HTMLElement>("#settings-details");
      await waitFor(() => expect(document.activeElement).toBe(block));
      expect(scroll).toHaveBeenCalledWith({ block: "start" });
    } finally {
      if (original === undefined) Reflect.deleteProperty(proto, "scrollIntoView");
      else proto.scrollIntoView = original;
    }
  });

  it("shows the default ticket preferences when nothing is stored", async () => {
    renderView();
    fireEvent.click(screen.getByRole("link", { name: "Tickets" }));
    const lines = screen.getByRole("button", { name: "Lines" });
    await waitFor(() => expect(lines.getAttribute("aria-pressed")).toBe("true"));
    expect(screen.getByRole("button", { name: "Cards" }).getAttribute("aria-pressed")).toBe(
      "false",
    );
    expect(screen.getByRole("button", { name: "Newest first" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(screen.getByRole("button", { name: "Absolute" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
  });
});
