import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { CalendarConnection, GitHubConnection, GoogleConnection } from "../bindings";

const GITHUB_TOKEN_URL =
  "https://github.com/settings/tokens/new?description=Quay%20timesheet&scopes=repo";

const mocks = vi.hoisted(() => ({
  githubConnection: vi.fn(),
  connectGithub: vi.fn(),
  disconnectGithub: vi.fn(),
  calendarConnection: vi.fn(),
  connectCalendar: vi.fn(),
  disconnectCalendar: vi.fn(),
  googleConnection: vi.fn(),
  googleClientId: vi.fn(),
  setGoogleClientId: vi.fn(),
  setGoogleClientSecret: vi.fn(),
  googleSignIn: vi.fn(),
  cancelGoogleSignIn: vi.fn(),
  disconnectGoogle: vi.fn(),
  dashboards: vi.fn(),
  saveDashboards: vi.fn(),
  openExternal: vi.fn(),
  listenCache: vi.fn(),
}));

vi.mock("../bindings", () => ({
  commands: {
    githubConnection: mocks.githubConnection,
    connectGithub: mocks.connectGithub,
    disconnectGithub: mocks.disconnectGithub,
    calendarConnection: mocks.calendarConnection,
    connectCalendar: mocks.connectCalendar,
    disconnectCalendar: mocks.disconnectCalendar,
    googleConnection: mocks.googleConnection,
    googleClientId: mocks.googleClientId,
    setGoogleClientId: mocks.setGoogleClientId,
    setGoogleClientSecret: mocks.setGoogleClientSecret,
    googleSignIn: mocks.googleSignIn,
    cancelGoogleSignIn: mocks.cancelGoogleSignIn,
    disconnectGoogle: mocks.disconnectGoogle,
    dashboards: mocks.dashboards,
    saveDashboards: mocks.saveDashboards,
    openExternal: mocks.openExternal,
  },
  events: { cacheChanged: { listen: mocks.listenCache } },
}));

import { IntegrationRows } from "./IntegrationRows";

const now = 1_800_000_000_000;
const github: GitHubConnection = {
  login: "sam-okafor",
  lastSynced: now - 3 * 60_000,
  lastError: null,
};
const calendar: CalendarConnection = { name: "Work", lastSynced: now - 2 * 60_000, lastError: null };
const google: GoogleConnection = { lastSynced: now - 4 * 60_000, lastError: null, needsSignIn: false };
let savedClientId: string | null = null;

function rowFor(name: string): HTMLElement {
  const node = screen.getByText(name).closest<HTMLElement>(".opt");
  if (!node) throw new Error(`${name} row not found`);
  return node;
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(Date, "now").mockReturnValue(now);
  mocks.listenCache.mockResolvedValue(() => {});
  mocks.githubConnection.mockResolvedValue({ status: "ok", data: null });
  mocks.calendarConnection.mockResolvedValue({ status: "ok", data: null });
  mocks.googleConnection.mockResolvedValue({ status: "ok", data: null });
  savedClientId = null;
  mocks.googleClientId.mockImplementation(() => Promise.resolve({ status: "ok", data: savedClientId }));
  mocks.setGoogleClientId.mockImplementation((id: string) => {
    savedClientId = id.trim() === "" ? null : id.trim();
    return Promise.resolve({ status: "ok", data: savedClientId });
  });
  mocks.setGoogleClientSecret.mockResolvedValue({ status: "ok", data: null });
  mocks.disconnectGithub.mockResolvedValue({ status: "ok", data: null });
  mocks.disconnectCalendar.mockResolvedValue({ status: "ok", data: null });
  mocks.disconnectGoogle.mockResolvedValue({ status: "ok", data: null });
  mocks.cancelGoogleSignIn.mockResolvedValue({ status: "ok", data: null });
  mocks.openExternal.mockResolvedValue({ status: "ok", data: null });
  mocks.dashboards.mockResolvedValue({
    status: "ok",
    data: [{ id: "support", name: "Support desk", panels: [] }],
  });
  mocks.saveDashboards.mockResolvedValue({ status: "ok", data: null });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Settings integration rows", () => {
  it("opens the GitHub window with steps, permissions, a focused token field and the token link", async () => {
    render(<IntegrationRows />);
    await flush();
    fireEvent.click(within(rowFor("GitHub")).getByRole("button", { name: "Connect" }));

    const dialog = screen.getByRole("dialog", { name: /^(Connect )?GitHub$/ });
    expect(dialog.textContent).toContain("Quay reads your commits and pull requests");
    expect(dialog.textContent).toContain("Tokens (classic)");
    expect(dialog.textContent).toContain("leave repo ticked");
    expect(dialog.textContent).toContain("Configure SSO");
    expect(dialog.textContent).toContain("Quay only reads");
    expect(dialog.querySelectorAll(".integration-dlg-steps li")).toHaveLength(5);

    const input = within(dialog).getByLabelText("Token") as HTMLInputElement;
    expect(input.type).toBe("password");
    expect(document.activeElement).toBe(input);

    fireEvent.click(within(dialog).getByRole("button", { name: "Open GitHub" }));
    expect(mocks.openExternal).toHaveBeenCalledWith(GITHUB_TOKEN_URL);
  });

  it("shows GitHub errors in the window, a spinner while checking, then Connected and last synced", async () => {
    const pending = deferred<{ status: "ok"; data: GitHubConnection }>();
    mocks.connectGithub
      .mockRejectedValueOnce({ kind: "auth", message: "GitHub rejected that token" })
      .mockImplementationOnce(() => pending.promise);
    render(<IntegrationRows />);
    await flush();
    const githubRow = () => rowFor("GitHub");
    fireEvent.click(within(githubRow()).getByRole("button", { name: "Connect" }));

    const dialog = screen.getByRole("dialog", { name: /^(Connect )?GitHub$/ });
    const input = within(dialog).getByLabelText("Token") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "ghp_fictional" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Connect" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe("GitHub rejected that token");

    // Retrying shows the spinner in place of the icon and keeps the window open.
    fireEvent.click(within(dialog).getByRole("button", { name: "Connect" }));
    await flush();
    const submit = within(dialog).getByRole("button", { name: "Connect" });
    expect(submit.getAttribute("aria-busy")).toBe("true");
    expect(submit.querySelector(".spin")).not.toBeNull();
    expect(submit.querySelector(".ico")).toBeNull();
    expect((within(dialog).getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.getByRole("dialog", { name: /^(Connect )?GitHub$/ })).toBeTruthy();

    await act(async () => {
      pending.resolve({ status: "ok", data: github });
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /^(Connect )?GitHub$/ })).toBeNull());
    const row = githubRow();
    const line = row.querySelector(".integration-row-text");
    expect(line?.textContent).toContain("GitHub");
    expect(line?.textContent).toContain("sam-okafor");
    expect(line?.textContent).toContain("Connected");
    expect(line?.textContent).toContain("Synced 3m ago");
    expect(mocks.connectGithub).toHaveBeenCalledWith("ghp_fictional");
    expect(document.activeElement).toBe(within(row).getByRole("button", { name: "Change" }));
  });

  it("opens the same GitHub window from Change, closes on Cancel and Escape and disconnects from it", async () => {
    mocks.githubConnection.mockResolvedValue({ status: "ok", data: github });
    render(<IntegrationRows />);
    await waitFor(() => expect(within(rowFor("GitHub")).getByRole("button", { name: "Change" })).toBeTruthy());

    fireEvent.click(within(rowFor("GitHub")).getByRole("button", { name: "Change" }));
    let dialog = screen.getByRole("dialog", { name: /^(Connect )?GitHub$/ });
    expect(dialog.textContent).toContain("Tokens (classic)");
    expect(within(dialog).getByLabelText("Token")).toBeTruthy();
    expect(dialog.textContent).toContain("Connected");
    expect(within(dialog).getByRole("button", { name: "Disconnect" })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog", { name: /^(Connect )?GitHub$/ })).toBeNull();
    expect(document.activeElement).toBe(within(rowFor("GitHub")).getByRole("button", { name: "Change" }));

    fireEvent.click(within(rowFor("GitHub")).getByRole("button", { name: "Change" }));
    dialog = screen.getByRole("dialog", { name: /^(Connect )?GitHub$/ });
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: /^(Connect )?GitHub$/ })).toBeNull();
    expect(document.activeElement).toBe(within(rowFor("GitHub")).getByRole("button", { name: "Change" }));

    fireEvent.click(within(rowFor("GitHub")).getByRole("button", { name: "Change" }));
    dialog = screen.getByRole("dialog", { name: /^(Connect )?GitHub$/ });
    fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(mocks.disconnectGithub).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(within(rowFor("GitHub")).getByRole("button", { name: "Connect" })).toBeTruthy());
    expect(screen.queryByRole("dialog", { name: /^(Connect )?GitHub$/ })).toBeNull();
    expect(document.activeElement).toBe(within(rowFor("GitHub")).getByRole("button", { name: "Connect" }));
  });

  it("opens the Google Calendar window with steps and settings link, shows errors in the window and connects", async () => {
    const pending = deferred<{ status: "ok"; data: CalendarConnection }>();
    mocks.connectCalendar
      .mockRejectedValueOnce({
        kind: "invalid",
        message: "That link isn't a Google Calendar iCal feed",
      })
      .mockImplementationOnce(() => pending.promise);
    render(<IntegrationRows />);
    await flush();
    fireEvent.click(within(rowFor("Google Calendar")).getByRole("button", { name: "Connect" }));

    const dialog = screen.getByRole("dialog", { name: /^(Connect )?Google Calendar$/ });
    expect(dialog.textContent).toContain("private address. Read-only.");
    expect(dialog.querySelectorAll(".integration-dlg-steps li")).toHaveLength(3);
    expect(dialog.textContent).toContain("Secret address in iCal format");
    fireEvent.click(within(dialog).getByRole("button", { name: "Open Google Calendar settings" }));
    expect(mocks.openExternal).toHaveBeenCalledWith("https://calendar.google.com/calendar/r/settings");

    const input = within(dialog).getByLabelText("Secret address") as HTMLInputElement;
    expect(input.type).toBe("password");
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: "https://calendar.example/feed.ics" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Connect" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe(
      "That link isn't a Google Calendar iCal feed",
    );

    fireEvent.click(within(dialog).getByRole("button", { name: "Connect" }));
    await flush();
    const submit = within(dialog).getByRole("button", { name: "Connect" });
    expect(submit.getAttribute("aria-busy")).toBe("true");
    expect(submit.querySelector(".spin")).not.toBeNull();
    expect(submit.querySelector(".ico")).toBeNull();

    await act(async () => {
      pending.resolve({ status: "ok", data: calendar });
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: /^(Connect )?Google Calendar$/ })).toBeNull(),
    );
    const row = rowFor("Google Calendar");
    const line = row.querySelector(".integration-row-text");
    expect(line?.textContent).toContain("Google Calendar");
    expect(line?.textContent).toContain("Work");
    expect(line?.textContent).toContain("Connected");
    expect(line?.textContent).toContain("Synced 2m ago");
    expect(mocks.connectCalendar).toHaveBeenCalledWith("https://calendar.example/feed.ics");

    fireEvent.click(within(row).getByRole("button", { name: "Change" }));
    const changed = screen.getByRole("dialog", { name: /^(Connect )?Google Calendar$/ });
    expect(within(changed).getByLabelText("Secret address")).toBeTruthy();
    fireEvent.click(within(changed).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog", { name: /^(Connect )?Google Calendar$/ })).toBeNull();
    fireEvent.click(within(row).getByRole("button", { name: "Change" }));
    fireEvent.keyDown(screen.getByRole("dialog", { name: /^(Connect )?Google Calendar$/ }), {
      key: "Escape",
    });
    expect(screen.queryByRole("dialog", { name: /^(Connect )?Google Calendar$/ })).toBeNull();
  });

  it("opens the Google Tasks window, saves the client ID and secret, shows a spinner and signs in", async () => {
    const pending = deferred<{ status: "ok"; data: GoogleConnection }>();
    mocks.googleSignIn.mockImplementation(() => pending.promise);
    render(<IntegrationRows />);
    await flush();
    fireEvent.click(within(rowFor("Google Tasks")).getByRole("button", { name: "Connect" }));

    const dialog = screen.getByRole("dialog", { name: /^(Connect )?Google Tasks$/ });
    await flush();
    expect(dialog.textContent).toContain("Google needs an OAuth client of your own");
    expect(dialog.querySelectorAll(".integration-dlg-steps li")).toHaveLength(6);
    expect(dialog.textContent).toContain("https://www.googleapis.com/auth/tasks");
    expect(dialog.textContent).toContain("This is the only scope Quay requests");
    expect(dialog.textContent).toContain("signs you out after 7 days");
    expect(dialog.textContent).toContain("not treat a desktop app's client secret as confidential");
    expect(dialog.textContent).toContain("keychain");
    fireEvent.click(within(dialog).getByRole("button", { name: "Open Google Cloud" }));
    expect(mocks.openExternal).toHaveBeenCalledWith("https://console.cloud.google.com/");

    const idInput = within(dialog).getByLabelText("Client ID") as HTMLInputElement;
    const secretInput = within(dialog).getByLabelText("Client secret") as HTMLInputElement;
    expect(idInput.type).toBe("text");
    expect(secretInput.type).toBe("password");
    expect(document.activeElement).toBe(idInput);
    fireEvent.change(idInput, { target: { value: " client-id.apps.googleusercontent.com " } });
    fireEvent.change(secretInput, { target: { value: " desktop-secret " } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign in with Google" }));

    await waitFor(() => expect(mocks.googleSignIn).toHaveBeenCalledTimes(1));
    expect(mocks.setGoogleClientId).toHaveBeenCalledWith("client-id.apps.googleusercontent.com");
    expect(mocks.setGoogleClientSecret).toHaveBeenCalledWith("desktop-secret");
    const submit = within(dialog).getByRole("button", { name: "Sign in with Google" });
    expect(submit.getAttribute("aria-busy")).toBe("true");
    expect(submit.querySelector(".spin")).not.toBeNull();
    expect(submit.querySelector(".ico")).toBeNull();
    expect((within(dialog).getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.getByRole("dialog", { name: /^(Connect )?Google Tasks$/ })).toBeTruthy();

    await act(async () => {
      pending.resolve({ status: "ok", data: google });
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /^(Connect )?Google Tasks$/ })).toBeNull());
    const row = rowFor("Google Tasks");
    const line = row.querySelector(".integration-row-text");
    expect(line?.textContent).toContain("Google Tasks");
    expect(line?.textContent).toContain("Connected");
    expect(line?.textContent).toContain("Synced 4m ago");
    expect(document.activeElement).toBe(within(row).getByRole("button", { name: "Change" }));
  });

  it("opens the same Google Tasks window from Change and closes on Cancel or Escape", async () => {
    mocks.googleConnection.mockResolvedValue({ status: "ok", data: google });
    render(<IntegrationRows />);
    await waitFor(() => expect(within(rowFor("Google Tasks")).getByRole("button", { name: "Change" })).toBeTruthy());
    fireEvent.click(within(rowFor("Google Tasks")).getByRole("button", { name: "Change" }));
    let dialog = screen.getByRole("dialog", { name: /^(Connect )?Google Tasks$/ });
    expect(within(dialog).getByLabelText("Client ID")).toBeTruthy();
    expect(within(dialog).getByLabelText("Client secret")).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Disconnect" })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog", { name: /^(Connect )?Google Tasks$/ })).toBeNull();
    expect(document.activeElement).toBe(within(rowFor("Google Tasks")).getByRole("button", { name: "Change" }));

    fireEvent.click(within(rowFor("Google Tasks")).getByRole("button", { name: "Change" }));
    dialog = screen.getByRole("dialog", { name: /^(Connect )?Google Tasks$/ });
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: /^(Connect )?Google Tasks$/ })).toBeNull();
  });

  it("prefills the Client ID and shows errors in the Google Tasks window", async () => {
    savedClientId = "built-in.apps.googleusercontent.com";
    mocks.googleSignIn.mockRejectedValue({ kind: "invalid", message: "Add a Google OAuth client ID first" });
    render(<IntegrationRows />);
    await flush();
    fireEvent.click(within(rowFor("Google Tasks")).getByRole("button", { name: "Connect" }));
    const dialog = screen.getByRole("dialog", { name: /^(Connect )?Google Tasks$/ });
    const idInput = within(dialog).getByLabelText("Client ID") as HTMLInputElement;
    await waitFor(() => expect(idInput.value).toBe("built-in.apps.googleusercontent.com"));

    fireEvent.click(within(dialog).getByRole("button", { name: "Sign in with Google" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe("Add a Google OAuth client ID first");
    expect(mocks.setGoogleClientId).not.toHaveBeenCalled();
    expect(mocks.setGoogleClientSecret).not.toHaveBeenCalled();
  });

  it("closes the Google Tasks window on Cancel when sign-in has no client ID", async () => {
    mocks.googleSignIn.mockRejectedValue({ kind: "invalid", message: "Add a Google OAuth client ID first" });
    render(<IntegrationRows />);
    await flush();
    fireEvent.click(within(rowFor("Google Tasks")).getByRole("button", { name: "Connect" }));
    const dialog = screen.getByRole("dialog", { name: /^(Connect )?Google Tasks$/ });
    await flush();
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign in with Google" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe("Add a Google OAuth client ID first");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog", { name: /^(Connect )?Google Tasks$/ })).toBeNull();
    expect(within(rowFor("Google Tasks")).getByRole("button", { name: "Connect" })).toBeTruthy();
  });

  it("keeps account, status and error inline with full text in titles and the window", async () => {
    const longLogin = "organisation-member-with-a-very-long-github-login-name";
    const longError = "GitHub rate limit reached, try again later, after another very long explanation";
    mocks.githubConnection.mockResolvedValue({
      status: "ok",
      data: { login: longLogin, lastSynced: now - 60_000, lastError: longError },
    });
    mocks.calendarConnection.mockResolvedValue({ status: "ok", data: calendar });
    mocks.googleConnection.mockResolvedValue({ status: "ok", data: google });
    render(<IntegrationRows />);
    await waitFor(() =>
      expect(screen.getByText("GitHub rate limit reached, try again later, after another very long explanation")).toBeTruthy(),
    );

    const githubRow = rowFor("GitHub");
    const ghLine = githubRow.querySelector(".integration-row-text");
    expect(ghLine?.textContent).toContain("GitHub");
    expect(ghLine?.textContent).toContain(longLogin);
    expect(ghLine?.textContent).toContain("Connected");
    expect(ghLine?.textContent).toContain("Synced 1m ago");
    expect(ghLine?.textContent).toContain(longError);
    expect(within(ghLine as HTMLElement).getByText(longLogin).getAttribute("title")).toBe(longLogin);
    const errorTag = within(ghLine as HTMLElement).getByText(longError, { selector: ".tag" });
    expect(errorTag.getAttribute("title")).toBe(longError);

    const calendarRow = rowFor("Google Calendar");
    const calLine = calendarRow.querySelector(".integration-row-text");
    expect(calLine?.textContent).toContain("Google Calendar");
    expect(calLine?.textContent).toContain("Work");
    expect(calLine?.textContent).toContain("Connected");
    expect(calLine?.textContent).toContain("Synced 2m ago");
    expect(within(calLine as HTMLElement).getByText("Work").getAttribute("title")).toBe("Work");

    fireEvent.click(within(githubRow).getByRole("button", { name: "Change" }));
    const dialog = screen.getByRole("dialog", { name: /^(Connect )?GitHub$/ });
    expect(within(dialog).getByRole("alert").textContent).toBe(longError);
  });

  it("adds a Tasks panel once to the first dashboard and says when it is already there", async () => {
    mocks.googleConnection.mockResolvedValue({ status: "ok", data: google });
    render(<IntegrationRows />);
    await waitFor(() =>
      expect(within(rowFor("Google Tasks")).getByRole("button", { name: "Add Tasks panel to dashboard" })).toBeTruthy(),
    );
    const button = () => within(rowFor("Google Tasks")).getByRole("button", { name: "Add Tasks panel to dashboard" });
    fireEvent.click(button());
    await waitFor(() => expect(mocks.saveDashboards).toHaveBeenCalledTimes(1));
    const saved = mocks.saveDashboards.mock.calls[0]?.[0] as Array<{
      id: string;
      panels: Array<{ title: string; accent: string; width: string; kind: { type: string; listId: string | null } }>;
    }>;
    expect(saved[0]?.id).toBe("support");
    const added = saved[0]?.panels[0];
    expect(added?.title).toBe("Tasks");
    expect(added?.width).toBe("third");
    expect(added?.accent).toBe("#1d6b57");
    expect(added?.kind).toEqual({ type: "tasks", listId: null });
    expect((await screen.findByText("Added to Support desk")).textContent).toBe("Added to Support desk");

    // A dashboard that already has a Tasks panel is left untouched.
    mocks.saveDashboards.mockClear();
    mocks.dashboards.mockResolvedValue({
      status: "ok",
      data: [{ id: "support", name: "Support desk", panels: saved[0]?.panels ?? [] }],
    });
    fireEvent.click(button());
    expect((await screen.findByText("Already on the dashboard")).textContent).toBe("Already on the dashboard");
    expect(mocks.saveDashboards).not.toHaveBeenCalled();
  });

  it("shows Sign in again for a revoked Google refresh token and opens the Google Tasks window", async () => {
    mocks.googleConnection.mockResolvedValue({
      status: "ok",
      data: { lastSynced: now - 3_600_000, lastError: "Sign in again", needsSignIn: true },
    });
    render(<IntegrationRows />);
    const row = await waitFor(() => rowFor("Google Tasks"));
    expect(within(row).getByText("Sign in again", { selector: ".tag" })).toBeTruthy();
    fireEvent.click(within(row).getByRole("button", { name: "Sign in again" }));
    expect(screen.getByRole("dialog", { name: /^(Connect )?Google Tasks$/ })).toBeTruthy();
    expect(screen.getByLabelText("Client ID")).toBeTruthy();
    expect(screen.getByLabelText("Client secret")).toBeTruthy();
  });
});
