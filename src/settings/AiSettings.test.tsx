import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { AiOverview, AiSettings as Settings } from "../bindings";

const mocks = vi.hoisted(() => ({
  aiOverview: vi.fn(),
  aiSaveSettings: vi.fn(),
  aiSetKey: vi.fn(),
  aiClearKey: vi.fn(),
  aiModels: vi.fn(),
  aiGoUsage: vi.fn(),
  aiTestOther: vi.fn(),
  aiChatgptStart: vi.fn(),
  aiChatgptCancel: vi.fn(),
  aiChatgptSignOut: vi.fn(),
  openExternal: vi.fn(),
}));

vi.mock("../bindings", () => ({
  OPENCODE_KEY_URL: "https://opencode.ai/auth",
  commands: {
    aiOverview: mocks.aiOverview,
    aiSaveSettings: mocks.aiSaveSettings,
    aiSetKey: mocks.aiSetKey,
    aiClearKey: mocks.aiClearKey,
    aiModels: mocks.aiModels,
    aiGoUsage: mocks.aiGoUsage,
    aiTestOther: mocks.aiTestOther,
    aiChatgptStart: mocks.aiChatgptStart,
    aiChatgptCancel: mocks.aiChatgptCancel,
    aiChatgptSignOut: mocks.aiChatgptSignOut,
    openExternal: mocks.openExternal,
  },
  events: { aiStream: { listen: vi.fn(() => Promise.resolve(() => {})) } },
}));

import { AiSettings } from "./AiSettings";

function settings(overrides: Partial<Settings> = {}): Settings {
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
    sensitiveWords: ["password", "password reset", "credentials", "2FA", "MFA", "login details"],
    ...overrides,
  };
}

function overview(overrides: Partial<AiOverview> = {}): AiOverview {
  return {
    settings: settings(),
    chatgpt: {
      signedIn: false,
      email: null,
      needsSignIn: false,
      signingIn: false,
      lastError: null,
    },
    keys: { opencodeGo: true, opencodeZen: false, other: false },
    usageToday: 6,
    ...overrides,
  };
}

function mockOverview(value: AiOverview) {
  mocks.aiOverview.mockResolvedValue({ status: "ok", data: value });
  mocks.aiSaveSettings.mockImplementation((next: Settings) =>
    Promise.resolve({ status: "ok", data: { ...value, settings: next } }),
  );
  mocks.aiSetKey.mockImplementation((provider: string) =>
    Promise.resolve({
      status: "ok",
      data: {
        ...value,
        keys: {
          ...value.keys,
          opencodeGo: provider === "openCodeGo" ? true : value.keys.opencodeGo,
          opencodeZen: provider === "openCodeZen" ? true : value.keys.opencodeZen,
          other: provider === "other" ? true : value.keys.other,
        },
      },
    }),
  );
  mocks.aiClearKey.mockResolvedValue({
    status: "ok",
    data: { ...value, keys: { opencodeGo: false, opencodeZen: false, other: false } },
  });
  mocks.aiModels.mockImplementation((provider: string) => {
    if (provider === "openCodeGo") {
      return Promise.resolve({
        status: "ok",
        data: [
          { id: "glm-5.3", name: "GLM 5.3" },
          { id: "kimi-k3", name: "Kimi K3" },
        ],
      });
    }
    if (provider === "openCodeZen") {
      return Promise.resolve({
        status: "ok",
        data: [{ id: "claude-haiku-5-5", name: "Claude Haiku 5.5" }],
      });
    }
    return Promise.resolve({ status: "ok", data: [{ id: "qwen3:14b", name: "Qwen3 14B" }] });
  });
  mocks.aiGoUsage.mockResolvedValue({
    status: "ok",
    data: {
      rolling: { status: "ok", percent: 12, resetsAt: "2026-12-18T18:40:00.000Z" },
      weekly: { status: "ok", percent: 31, resetsAt: "2026-12-21T00:00:00.000Z" },
      monthly: { status: "ok", percent: 18, resetsAt: "2026-12-31T00:00:00.000Z" },
    },
  });
  mocks.openExternal.mockResolvedValue({ status: "ok", data: null });
  mocks.aiChatgptStart.mockResolvedValue({ status: "ok", data: null });
  mocks.aiChatgptCancel.mockResolvedValue({ status: "ok", data: null });
  mocks.aiChatgptSignOut.mockResolvedValue({ status: "ok", data: value });
  mocks.aiTestOther.mockResolvedValue({ status: "ok", data: "OK" });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockOverview(overview());
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Settings AI", () => {
  it("shows the provider choices, Go models and usage meters", async () => {
    const { container } = render(<AiSettings />);
    await screen.findByRole("heading", { name: "AI" });
    await screen.findByText("GLM 5.3");
    expect((screen.getByRole("radio", { name: /OpenCode Go/ }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByPlaceholderText("Saved")).toBeTruthy();
    const meters = container.querySelectorAll(".meter");
    expect(meters).toHaveLength(3);
    expect(meters[0]?.textContent).toContain("5 hours");
    expect(meters[0]?.textContent).toContain("12%");
    expect(meters[1]?.textContent).toContain("31%");
    expect(meters[2]?.textContent).toContain("18%");
    expect(screen.getAllByText("Get a key").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("When I ask")).toBeTruthy();
    expect(screen.getByText("Keep tickets from AI")).toBeTruthy();
    const words = container.querySelectorAll(".word");
    expect(words).toHaveLength(6);
  });

  it("saves provider changes, run mode, features and privacy toggles", async () => {
    render(<AiSettings />);
    await screen.findByRole("radio", { name: /Other/ });
    fireEvent.click(screen.getByRole("radio", { name: /OpenCode Zen/ }));
    await waitFor(() =>
      expect(mocks.aiSaveSettings).toHaveBeenCalledWith(expect.objectContaining({ provider: "openCodeZen" })),
    );

    fireEvent.click(screen.getByRole("radio", { name: /Automatically/ }));
    await screen.findByText("6 of 40 used today");
    fireEvent.click(screen.getByLabelText("Similar tickets"));
    await waitFor(() =>
      expect(mocks.aiSaveSettings).toHaveBeenLastCalledWith(
        expect.objectContaining({ runMode: "automatic", autoSimilar: true }),
      ),
    );

    fireEvent.click(screen.getByLabelText("Like me tone"));
    await waitFor(() =>
      expect(mocks.aiSaveSettings).toHaveBeenLastCalledWith(expect.objectContaining({ likeMe: false })),
    );
    fireEvent.change(screen.getByLabelText("Show from"), { target: { value: "12" } });
    await waitFor(() =>
      expect(mocks.aiSaveSettings).toHaveBeenLastCalledWith(expect.objectContaining({ summaryThreshold: 12 })),
    );
    fireEvent.change(screen.getByLabelText("Search in"), { target: { value: "allSpaces" } });
    await waitFor(() =>
      expect(mocks.aiSaveSettings).toHaveBeenLastCalledWith(expect.objectContaining({ similarScope: "allSpaces" })),
    );
    fireEvent.click(screen.getByLabelText("Hide people"));
    await waitFor(() =>
      expect(mocks.aiSaveSettings).toHaveBeenLastCalledWith(
        expect.objectContaining({ privacy: expect.objectContaining({ hidePeople: false }) }),
      ),
    );
  });

  it("saves and removes sensitive words", async () => {
    const { container } = render(<AiSettings />);
    await screen.findByText("Keep tickets from AI");
    const input = screen.getByLabelText("Add a word");
    fireEvent.change(input, { target: { value: "recovery codes" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(mocks.aiSaveSettings).toHaveBeenCalledWith(
        expect.objectContaining({ sensitiveWords: expect.arrayContaining(["recovery codes"]) }),
      ),
    );
    const word = Array.from(container.querySelectorAll(".word")).find((node) =>
      node.textContent?.includes("recovery codes"),
    );
    expect(word).toBeDefined();
    fireEvent.click(within(word as HTMLElement).getByTitle("Remove"));
    await waitFor(() =>
      expect(mocks.aiSaveSettings).toHaveBeenLastCalledWith(
        expect.objectContaining({
          sensitiveWords: expect.not.arrayContaining(["recovery codes"]),
        }),
      ),
    );
  });

  it("shows ChatGPT sign-in states and cancels a pending sign-in", async () => {
    let current = overview();
    mocks.aiOverview.mockImplementation(() => Promise.resolve({ status: "ok", data: current }));
    mocks.aiChatgptStart.mockImplementation(() => {
      current = overview({
        chatgpt: {
          signedIn: false,
          email: null,
          needsSignIn: false,
          signingIn: true,
          lastError: null,
        },
      });
      return Promise.resolve({ status: "ok", data: null });
    });
    render(<AiSettings />);
    fireEvent.click(await screen.findByRole("radio", { name: /ChatGPT/ }));
    const start = await screen.findByRole("button", { name: "Continue with ChatGPT" });
    fireEvent.click(start);
    await waitFor(() => expect(mocks.aiChatgptStart).toHaveBeenCalled());
    await screen.findByText("Waiting for browser", {}, { timeout: 2500 });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(mocks.aiChatgptCancel).toHaveBeenCalled());
  });

  it("shows Sign in again when revoked and signs out when connected", async () => {
    const revoked = overview({
      chatgpt: {
        signedIn: false,
        email: null,
        needsSignIn: true,
        signingIn: false,
        lastError: "Your ChatGPT sign-in has expired.",
      },
    });
    currentOverview(revoked);
    const first = render(<AiSettings />);
    await screen.findByRole("button", { name: "Sign in again" }, { timeout: 2000 });
    expect(screen.getByRole("alert").textContent).toContain("expired");
    first.unmount();

    const signedIn = overview({
      chatgpt: {
        signedIn: true,
        email: "sam@example.com",
        needsSignIn: false,
        signingIn: false,
        lastError: null,
      },
    });
    currentOverview(signedIn);
    render(<AiSettings />);
    await screen.findByText("sam@example.com");
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(mocks.aiChatgptSignOut).toHaveBeenCalled());
  });

  it("saves OpenCode keys, opens Get a key and shows the limit reached state", async () => {
    const limited = overview();
    mocks.aiGoUsage.mockResolvedValue({
      status: "ok",
      data: {
        rolling: {
          status: "rate-limited",
          percent: 100,
          resetsAt: "2026-12-18T18:40:00.000Z",
        },
        weekly: { status: "ok", percent: 94, resetsAt: "2026-12-21T00:00:00.000Z" },
        monthly: { status: "ok", percent: 62, resetsAt: "2026-12-31T00:00:00.000Z" },
      },
    });
    mockOverview(limited);
    mocks.aiGoUsage.mockResolvedValue({
      status: "ok",
      data: {
        rolling: {
          status: "rate-limited",
          percent: 100,
          resetsAt: "2026-12-18T18:40:00.000Z",
        },
        weekly: { status: "ok", percent: 94, resetsAt: "2026-12-21T00:00:00.000Z" },
        monthly: { status: "ok", percent: 62, resetsAt: "2026-12-31T00:00:00.000Z" },
      },
    });
    render(<AiSettings />);
    await screen.findByText("Limit reached");
    await screen.findByText(/resets 18:40/);
    fireEvent.click(screen.getAllByText("Get a key")[0] as HTMLElement);
    await waitFor(() =>
      expect(mocks.openExternal).toHaveBeenCalledWith("https://opencode.ai/auth"),
    );

    const goKey = document.getElementById("go-key") as HTMLInputElement;
    fireEvent.change(goKey, { target: { value: "oc_sk_new" } });
    fireEvent.blur(goKey);
    expect(mocks.aiSetKey).not.toHaveBeenCalled();
    fireEvent.keyDown(goKey, { key: "Enter" });
    await waitFor(() => expect(mocks.aiSetKey).toHaveBeenCalledWith("openCodeGo", "oc_sk_new"));
  });

  it("asks for an explicit Save before showing the model and saving a new key", async () => {
    const noKeys = overview({
      keys: { opencodeGo: false, opencodeZen: false, other: false },
    });
    mockOverview(noKeys);
    let resolveSet: ((value: unknown) => void) | undefined;
    mocks.aiSetKey.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSet = resolve;
        }),
    );
    render(<AiSettings />);
    await screen.findByRole("radio", { name: /OpenCode Go/ });
    const goKey = document.getElementById("go-key") as HTMLInputElement;
    const field = goKey.closest(".field") as HTMLElement;
    expect(document.getElementById("go-model")).toBeNull();
    const save = within(field).getByRole("button", { name: "Save" });
    fireEvent.change(goKey, { target: { value: "oc_sk_new" } });
    fireEvent.blur(goKey);
    expect(mocks.aiSetKey).not.toHaveBeenCalled();
    fireEvent.click(save);
    await waitFor(() => expect(mocks.aiSetKey).toHaveBeenCalledWith("openCodeGo", "oc_sk_new"));
    expect(save.getAttribute("aria-busy")).toBe("true");
    expect(within(field).queryByText("Save")).toBeNull();
    expect(field.querySelector(".spin")).toBeTruthy();
    resolveSet?.({
      status: "ok",
      data: {
        ...noKeys,
        keys: { ...noKeys.keys, opencodeGo: true },
      },
    });
    await screen.findByText("GLM 5.3");
    expect(document.getElementById("go-model")).toBeTruthy();
    expect(screen.getByPlaceholderText("Saved")).toBeTruthy();
    expect(within(field).queryByRole("button", { name: "Save" })).toBeNull();
  });

  it("saves a Zen key with Enter, shows errors and keeps keys masked", async () => {
    mocks.aiSetKey.mockResolvedValueOnce({
      status: "error",
      error: { kind: "invalid", message: "OpenCode keys start with oc_sk_" },
    });
    render(<AiSettings />);
    await screen.findByRole("radio", { name: /OpenCode Zen/ });
    fireEvent.click(screen.getByRole("radio", { name: /OpenCode Zen/ }));
    const zen = document.getElementById("zen-key") as HTMLInputElement;
    await screen.findByRole("radio", { name: /OpenCode Zen/ });
    expect(document.getElementById("zen-model")).toBeNull();
    fireEvent.change(zen, { target: { value: "bad" } });
    fireEvent.blur(zen);
    expect(mocks.aiSetKey).not.toHaveBeenCalled();
    fireEvent.keyDown(zen, { key: "Enter" });
    await screen.findByText("OpenCode keys start with oc_sk_");
    expect(mocks.aiSetKey).toHaveBeenCalledWith("openCodeZen", "bad");
  });

  it("tests the Other endpoint with no user data and lists its models", async () => {
    const other = overview({
      settings: settings({ provider: "other", other: { baseUrl: "http://localhost:11434/v1", model: "qwen3:14b" } }),
      keys: { opencodeGo: false, opencodeZen: false, other: false },
    });
    mockOverview(other);
    render(<AiSettings />);
    const testButton = await screen.findByRole("button", { name: "Test" });
    await waitFor(() => expect(mocks.aiModels).toHaveBeenCalledWith("other"));
    fireEvent.click(testButton);
    await waitFor(() => expect(mocks.aiTestOther).toHaveBeenCalled());
    await screen.findByText("OK");
    expect((document.getElementById("other-base") as HTMLInputElement).value).toBe(
      "http://localhost:11434/v1",
    );
    expect((document.getElementById("other-model") as HTMLInputElement).value).toBe("qwen3:14b");
    expect(screen.getByPlaceholderText("Optional")).toBeTruthy();
    expect(screen.getByPlaceholderText("Optional").closest(".field")?.querySelector(".ai-save-btn")).toBeTruthy();
  });
});

function currentOverview(value: AiOverview) {
  mocks.aiOverview.mockImplementation(() => Promise.resolve({ status: "ok", data: value }));
  mocks.aiSaveSettings.mockImplementation((next: Settings) =>
    Promise.resolve({ status: "ok", data: { ...value, settings: next } }),
  );
  mocks.aiChatgptSignOut.mockResolvedValue({
    status: "ok",
    data: {
      ...value,
      chatgpt: { signedIn: false, email: null, needsSignIn: false, signingIn: false, lastError: null },
    },
  });
}
