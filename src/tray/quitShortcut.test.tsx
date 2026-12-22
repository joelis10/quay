import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  appInfo: vi.fn(),
  quitApp: vi.fn(),
}));

vi.mock("../bindings", () => ({
  commands: {
    appInfo: mocks.appInfo,
    quitApp: mocks.quitApp,
  },
}));

import { QuitShortcut } from "../shell/QuitShortcut";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.quitApp.mockResolvedValue({ status: "ok", data: null });
});

async function renderShortcut(platform: "macos" | "linux") {
  mocks.appInfo.mockResolvedValue({ status: "ok", data: { version: "0.1.0", platform } });
  const result = render(<QuitShortcut />);
  await waitFor(() => expect(mocks.appInfo).toHaveBeenCalled());
  await act(async () => {
    await Promise.resolve();
  });
  return result;
}

describe("Quit shortcut at the main window root", () => {
  it("maps ⌘Q to quit on macOS and ignores Ctrl+Q", async () => {
    await renderShortcut("macos");
    fireEvent.keyDown(window, { key: "q", ctrlKey: true });
    expect(mocks.quitApp).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: "q", metaKey: true });
    expect(mocks.quitApp).toHaveBeenCalledTimes(1);
  });

  it("maps Ctrl+Q to quit on Linux and ignores ⌘Q", async () => {
    await renderShortcut("linux");
    fireEvent.keyDown(window, { key: "q", metaKey: true });
    expect(mocks.quitApp).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: "q", ctrlKey: true });
    expect(mocks.quitApp).toHaveBeenCalledTimes(1);
  });

  it("works while typing in a field and removes its listener on unmount", async () => {
    const { unmount } = await renderShortcut("macos");
    const input = document.createElement("input");
    document.body.append(input);
    try {
      fireEvent.keyDown(input, { key: "q", metaKey: true });
      expect(mocks.quitApp).toHaveBeenCalledTimes(1);
    } finally {
      input.remove();
    }
    unmount();
    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.keyDown(window, { key: "q", metaKey: true });
    expect(mocks.quitApp).toHaveBeenCalledTimes(1);
  });
});
