import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { CommandError, SpaceSummary, TitleBar } from "../bindings";

const mocks = vi.hoisted(() => ({
  spaces: vi.fn(),
  uiState: vi.fn(),
  setUiState: vi.fn(),
  setSpaceColour: vi.fn(),
  resetSpaceColour: vi.fn(),
  listenCache: vi.fn(),
  titleBar: vi.fn(),
  setTitleBarStyle: vi.fn(),
  restartApp: vi.fn(),
  listenTitleBar: vi.fn(),
  uiStore: new Map<string, unknown>(),
  spaceData: [] as SpaceSummary[],
}));

vi.mock("../bindings", () => ({
  commands: {
    spaces: mocks.spaces,
    uiState: mocks.uiState,
    setUiState: mocks.setUiState,
    setSpaceColour: mocks.setSpaceColour,
    resetSpaceColour: mocks.resetSpaceColour,
    titleBar: mocks.titleBar,
    setTitleBarStyle: mocks.setTitleBarStyle,
    restartApp: mocks.restartApp,
  },
  events: {
    cacheChanged: { listen: mocks.listenCache },
    titleBar: { listen: mocks.listenTitleBar },
  },
}));

import { resetUiStateStoreForTests } from "../data/hooks";
import { AppearanceSettings } from "./AppearanceSettings";

function makeSpaces(): SpaceSummary[] {
  return [
    {
      space: { id: "1", key: "HAL", name: "Halden Logistics" },
      colour: "#e4572e",
      source: "logo",
      count: 3,
    },
    {
      space: { id: "2", key: "MFC", name: "Marlow & Finch" },
      colour: "#b23a6f",
      source: "custom",
      count: 2,
    },
    {
      space: { id: "3", key: "INT", name: "Internal" },
      colour: "#6b7480",
      source: "automatic",
      count: null,
    },
  ];
}

function titleBarInfo(overrides: Partial<TitleBar> = {}): TitleBar {
  return { supported: true, saved: "system", active: "system", insetLeft: 0, insetRight: 0, ...overrides };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.titleBar.mockResolvedValue({ status: "ok", data: titleBarInfo({ supported: false }) });
  mocks.listenTitleBar.mockResolvedValue(() => {});
  mocks.setTitleBarStyle.mockImplementation((style: TitleBar["saved"]) =>
    Promise.resolve({ status: "ok", data: titleBarInfo({ saved: style }) }),
  );
  mocks.restartApp.mockResolvedValue({ status: "ok", data: null });
  resetUiStateStoreForTests();
  mocks.uiStore.clear();
  mocks.spaceData = makeSpaces();
  mocks.listenCache.mockResolvedValue(() => {});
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
  mocks.spaces.mockImplementation(() =>
    Promise.resolve({ status: "ok", data: JSON.parse(JSON.stringify(mocks.spaceData)) }),
  );
  mocks.setSpaceColour.mockImplementation((key: string, colour: string) => {
    const space = mocks.spaceData.find((item) => item.space.key === key);
    if (!space) {
      const error: CommandError = { kind: "invalid", message: "Space not found" };
      return Promise.reject(error);
    }
    space.colour = colour.toLowerCase();
    space.source = "custom";
    return Promise.resolve({ status: "ok", data: null });
  });
  mocks.resetSpaceColour.mockImplementation((key: string) => {
    const space = mocks.spaceData.find((item) => item.space.key === key);
    if (space?.space.key === "HAL") {
      space.colour = "#e4572e";
      space.source = "logo";
    } else if (space) {
      space.colour = "#8a6d3b";
      space.source = "automatic";
    }
    return Promise.resolve({ status: "ok", data: null });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  document.getElementById("quay-accent")?.remove();
  document.documentElement.removeAttribute("data-theme");
});

async function renderAppearance() {
  const utils = render(<AppearanceSettings />);
  await screen.findByRole("table");
  return utils;
}

describe("Appearance settings", () => {
  it("switches theme between light, dark and system", async () => {
    mocks.uiStore.set("theme", "light");
    await renderAppearance();
    const themeGroup = screen.getByRole("group", { name: "Theme" });
    const light = within(themeGroup).getByRole("button", { name: "Light" });
    const dark = within(themeGroup).getByRole("button", { name: "Dark" });
    const system = within(themeGroup).getByRole("button", { name: "System" });
    await waitFor(() => expect(light.getAttribute("aria-pressed")).toBe("true"));
    expect(document.documentElement.dataset.theme).toBe("light");

    fireEvent.click(dark);
    expect(mocks.setUiState).toHaveBeenCalledWith("theme", JSON.stringify("dark"));
    expect(dark.getAttribute("aria-pressed")).toBe("true");
    await waitFor(() => expect(document.documentElement.dataset.theme).toBe("dark"));

    fireEvent.click(system);
    expect(system.getAttribute("aria-pressed")).toBe("true");
    expect(mocks.uiStore.get("theme")).toBe("system");
  });

  it("applies accent presets live and keeps pine as the default", async () => {
    await renderAppearance();
    const accentGroup = screen.getByRole("group", { name: "Accent" });
    const presets = within(accentGroup).getAllByRole("button");
    expect(presets).toHaveLength(12);
    const pine = within(accentGroup).getByRole("button", { name: "Pine" });
    await waitFor(() => expect(pine.getAttribute("aria-pressed")).toBe("true"));
    expect(document.getElementById("quay-accent")?.textContent).toContain("--accent: #1d6b57");

    const teal = within(accentGroup).getByRole("button", { name: "Teal" });
    fireEvent.click(teal);
    expect(mocks.setUiState).toHaveBeenCalledWith("accent", JSON.stringify("#0f7c86"));
    expect(teal.getAttribute("aria-pressed")).toBe("true");
    expect(pine.getAttribute("aria-pressed")).toBe("false");
    await waitFor(() =>
      expect(document.getElementById("quay-accent")?.textContent).toContain("--accent: #0f7c86"),
    );
  });

  it("tints the sidebar by default and turns it off with the switch", async () => {
    await renderAppearance();
    const toggle = screen.getByRole<HTMLInputElement>("checkbox", { name: "Tint the sidebar" });
    await waitFor(() => expect(toggle.disabled).toBe(false));
    expect(toggle.checked).toBe(true);
    await waitFor(() => expect(document.documentElement.dataset.sideTint).toBe("on"));

    fireEvent.click(toggle);
    expect(mocks.setUiState).toHaveBeenCalledWith("sidebarTint", JSON.stringify(false));
    await waitFor(() => expect(document.documentElement.dataset.sideTint).toBe("off"));
    expect(toggle.checked).toBe(false);
  });

  it("offers six emoji skin tones and saves the default in ui_state", async () => {
    mocks.uiStore.set("emojiSkinTone", 4);
    await renderAppearance();
    const group = screen.getByRole("group", { name: "Emoji skin tone" });
    expect(group.closest(".opt")?.textContent).toContain("Emoji skin tone");
    const samples = [
      ["Default", "👋"],
      ["Light", "👋🏻"],
      ["Medium-light", "👋🏼"],
      ["Medium", "👋🏽"],
      ["Medium-dark", "👋🏾"],
      ["Dark", "👋🏿"],
    ] as const;
    for (const [label, sample] of samples) {
      const button = within(group).getByRole("button", { name: label });
      expect(button.textContent).toBe(sample);
    }
    const mediumDark = within(group).getByRole("button", { name: "Medium-dark" });
    await waitFor(() => expect(mediumDark.getAttribute("aria-pressed")).toBe("true"));
    expect(within(group).getByRole("button", { name: "Default" }).getAttribute("aria-pressed")).toBe(
      "false",
    );

    const medium = within(group).getByRole("button", { name: "Medium" });
    fireEvent.click(medium);
    expect(medium.getAttribute("aria-pressed")).toBe("true");
    expect(mediumDark.getAttribute("aria-pressed")).toBe("false");
    expect(mocks.setUiState).toHaveBeenCalledWith("emojiSkinTone", JSON.stringify(3));
    expect(mocks.uiStore.get("emojiSkinTone")).toBe(3);
  });

  it("validates hex input in the custom colour picker", async () => {
    mocks.uiStore.set("accent", "#123456");
    await renderAppearance();
    const custom = screen.getByRole("button", { name: "Custom colour" });
    await waitFor(() => expect(custom.getAttribute("aria-pressed")).toBe("true"));
    fireEvent.click(custom);
    const dialog = screen.getByRole("dialog", { name: "Pick a colour" });
    const hex = within(dialog).getByLabelText("Hex colour") as HTMLInputElement;
    expect(hex.value).toBe("#123456");
    expect(within(dialog).getByText(/On light/).parentElement?.textContent).toMatch(/\d+\.\d:1/);
    expect(within(dialog).getByRole("slider", { name: "Hue" })).toBeTruthy();
    expect(within(dialog).getByRole("slider", { name: "Saturation and brightness" })).toBeTruthy();

    fireEvent.change(hex, { target: { value: "#12345" } });
    expect(within(dialog).getByRole("alert").textContent).toBe("Use a 6-digit hex colour");
    expect((within(dialog).getByRole("button", { name: "Use" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(hex.getAttribute("aria-invalid")).toBe("true");

    fireEvent.change(hex, { target: { value: "#AABBCC" } });
    expect(within(dialog).queryByRole("alert")).toBeNull();
    expect((within(dialog).getByRole("button", { name: "Use" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Use" }));
    expect(mocks.setUiState).toHaveBeenCalledWith("accent", JSON.stringify("#aabbcc"));
    expect(screen.queryByRole("dialog", { name: "Pick a colour" })).toBeNull();
    await waitFor(() =>
      expect(document.getElementById("quay-accent")?.textContent).toContain("--accent: #aabbcc"),
    );
  });

  it("lets a custom Space colour be chosen and reset back to the logo colour", async () => {
    await renderAppearance();
    const halRow = document.querySelector<HTMLElement>('tr[data-space="HAL"]');
    const mfcRow = document.querySelector<HTMLElement>('tr[data-space="MFC"]');
    const intRow = document.querySelector<HTMLElement>('tr[data-space="INT"]');
    if (!halRow || !mfcRow || !intRow) throw new Error("Space rows missing");

    expect(within(halRow).getByText("From logo")).toBeTruthy();
    expect(within(mfcRow).getByText("Custom")).toBeTruthy();
    expect(within(intRow).getByText("Automatic")).toBeTruthy();
    expect(within(halRow).getByText("#E4572E")).toBeTruthy();
    expect(within(mfcRow).getByRole("button", { name: "Reset" })).toBeTruthy();
    expect(within(halRow).queryByRole("button", { name: "Reset" })).toBeNull();
    expect(halRow.querySelector(".key")?.textContent).toBe("HAL-482");

    fireEvent.click(within(halRow).getByRole("button", { name: /^Change colour for Halden Logistics/ }));
    const dialog = screen.getByRole("dialog", { name: "Pick a colour" });
    const hex = within(dialog).getByLabelText("Hex colour") as HTMLInputElement;
    expect(hex.value).toBe("#E4572E");
    fireEvent.change(hex, { target: { value: "#123456" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Use" }));
    expect(mocks.setSpaceColour).toHaveBeenCalledWith("HAL", "#123456");
    await waitFor(() => {
      const row = document.querySelector<HTMLElement>('tr[data-space="HAL"]');
      expect(row && within(row).queryByText("Custom")).not.toBeNull();
      expect(row && within(row).getByText("#123456")).toBeTruthy();
    });

    const updatedRow = document.querySelector<HTMLElement>('tr[data-space="HAL"]');
    if (!updatedRow) throw new Error("HAL row missing");
    fireEvent.click(within(updatedRow).getByRole("button", { name: "Reset" }));
    expect(mocks.resetSpaceColour).toHaveBeenCalledWith("HAL");
    await waitFor(() => {
      const row = document.querySelector<HTMLElement>('tr[data-space="HAL"]');
      expect(row && within(row).queryByText("From logo")).not.toBeNull();
      expect(row && within(row).getByText("#E4572E")).toBeTruthy();
      expect(row && within(row).queryByRole("button", { name: "Reset" })).toBeNull();
    });
  });

  describe("title bar", () => {
    it("is hidden where the platform has no choice", async () => {
      await renderAppearance();
      await waitFor(() => expect(mocks.titleBar).toHaveBeenCalled());
      expect(screen.queryByRole("group", { name: "Title bar" })).toBeNull();
    });

    it("defaults to System and saves Combined for the next start", async () => {
      mocks.titleBar.mockResolvedValue({ status: "ok", data: titleBarInfo() });
      await renderAppearance();
      const group = await screen.findByRole("group", { name: "Title bar" });
      expect(within(group).getByRole("button", { name: "System" }).getAttribute("aria-pressed")).toBe("true");
      expect(screen.queryByRole("button", { name: "Restart now" })).toBeNull();

      fireEvent.click(within(group).getByRole("button", { name: "Combined" }));
      await waitFor(() => expect(mocks.setTitleBarStyle).toHaveBeenCalledWith("combined"));
      expect(within(group).getByRole("button", { name: "Combined" }).getAttribute("aria-pressed")).toBe("true");
      const restart = await screen.findByRole("button", { name: "Restart now" });

      fireEvent.click(restart);
      await waitFor(() => expect(mocks.restartApp).toHaveBeenCalledTimes(1));
    });

    it("drops Restart now when the choice goes back to the running style", async () => {
      mocks.titleBar.mockResolvedValue({ status: "ok", data: titleBarInfo({ saved: "combined" }) });
      await renderAppearance();
      await screen.findByRole("button", { name: "Restart now" });
      const group = screen.getByRole("group", { name: "Title bar" });
      fireEvent.click(within(group).getByRole("button", { name: "System" }));
      await waitFor(() => expect(mocks.setTitleBarStyle).toHaveBeenCalledWith("system"));
      await waitFor(() => expect(screen.queryByRole("button", { name: "Restart now" })).toBeNull());
    });

    it("puts the old choice back and says so when saving fails", async () => {
      mocks.titleBar.mockResolvedValue({ status: "ok", data: titleBarInfo() });
      mocks.setTitleBarStyle.mockResolvedValue({
        status: "error",
        error: { kind: "storage", message: "disk full" },
      });
      await renderAppearance();
      const group = await screen.findByRole("group", { name: "Title bar" });
      fireEvent.click(within(group).getByRole("button", { name: "Combined" }));
      await screen.findByRole("alert");
      expect(within(group).getByRole("button", { name: "System" }).getAttribute("aria-pressed")).toBe("true");
      expect(screen.queryByRole("button", { name: "Restart now" })).toBeNull();
    });
  });
});
