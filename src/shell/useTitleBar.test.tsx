import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, waitFor } from "@testing-library/react";
import type { TitleBar } from "../bindings";

const mocks = vi.hoisted(() => ({
  titleBar: vi.fn(),
  titleBarClick: vi.fn(),
  titleBarScheme: vi.fn(),
  listen: vi.fn(),
  emit: null as null | ((info: TitleBar) => void),
}));

vi.mock("../bindings", () => ({
  commands: { titleBar: mocks.titleBar, titleBarClick: mocks.titleBarClick, titleBarScheme: mocks.titleBarScheme },
  events: { titleBar: { listen: mocks.listen } },
}));

import { isDragRegion, useAppliedTitleBar } from "./useTitleBar";

function info(overrides: Partial<TitleBar> = {}): TitleBar {
  return { supported: true, saved: "combined", active: "combined", insetLeft: 0, insetRight: 104, ...overrides };
}

function Host() {
  useAppliedTitleBar();
  return (
    <header data-tauri-drag-region="deep" data-testid="head">
      <span data-testid="title">Settings</span>
      <button type="button" data-testid="button">
        Back
      </button>
      <div data-tauri-drag-region="false">
        <span data-testid="tools">Tools</span>
      </div>
    </header>
  );
}

// Stands in for Tauri's drag script, which listens on the document.
const tauriDrag = vi.fn();

function press(target: Element, button: number, detail: number): MouseEvent {
  const event = new MouseEvent("mousedown", { bubbles: true, cancelable: true, composed: true, button, detail });
  target.dispatchEvent(event);
  return event;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.emit = null;
  mocks.titleBarClick.mockResolvedValue({ status: "ok", data: null });
  mocks.titleBarScheme.mockResolvedValue({ status: "ok", data: null });
  mocks.listen.mockImplementation((handler: (event: { payload: TitleBar }) => void) => {
    mocks.emit = (payload) => handler({ payload });
    return Promise.resolve(() => {});
  });
  document.addEventListener("mousedown", tauriDrag);
});

afterEach(() => {
  document.removeEventListener("mousedown", tauriDrag);
});

describe("isDragRegion", () => {
  it("follows Tauri's drag region rules", () => {
    const head = document.createElement("header");
    head.setAttribute("data-tauri-drag-region", "deep");
    const span = document.createElement("span");
    const button = document.createElement("button");
    const off = document.createElement("div");
    off.setAttribute("data-tauri-drag-region", "false");
    const self = document.createElement("div");
    self.setAttribute("data-tauri-drag-region", "");
    const inner = document.createElement("span");
    expect(isDragRegion([span, head, document.body])).toBe(true);
    expect(isDragRegion([button, head])).toBe(false);
    expect(isDragRegion([span, off, head])).toBe(false);
    expect(isDragRegion([self])).toBe(true);
    expect(isDragRegion([inner, self])).toBe(false);
    expect(isDragRegion([span, document.body])).toBe(false);
    const roleButton = document.createElement("div");
    roleButton.setAttribute("role", "button");
    expect(isDragRegion([roleButton, head])).toBe(false);
  });
});

describe("useAppliedTitleBar", () => {
  it("leaves everything to Tauri with the system title bar", async () => {
    mocks.titleBar.mockResolvedValue({ status: "ok", data: info({ saved: "system", active: "system" }) });
    const view = render(<Host />);
    await waitFor(() => expect(mocks.titleBar).toHaveBeenCalled());
    expect(document.documentElement.dataset.titlebar).toBeUndefined();
    const event = press(view.getByTestId("title"), 0, 2);
    expect(event.defaultPrevented).toBe(false);
    expect(tauriDrag).toHaveBeenCalledTimes(1);
    expect(mocks.titleBarClick).not.toHaveBeenCalled();
  });

  it("marks the document and reserves room for the buttons", async () => {
    mocks.titleBar.mockResolvedValue({ status: "ok", data: info() });
    const view = render(<Host />);
    const root = document.documentElement;
    await waitFor(() => expect(root.dataset.titlebar).toBe("combined"));
    expect(root.style.getPropertyValue("--wb-left")).toBe("0px");
    expect(root.style.getPropertyValue("--wb-right")).toBe("104px");

    act(() => mocks.emit?.(info({ insetLeft: 96, insetRight: 0 })));
    expect(root.style.getPropertyValue("--wb-left")).toBe("96px");
    expect(root.style.getPropertyValue("--wb-right")).toBe("0px");

    view.unmount();
    expect(root.dataset.titlebar).toBeUndefined();
    expect(root.style.getPropertyValue("--wb-right")).toBe("");
  });

  it("hands double, middle and secondary clicks on drag areas to the desktop", async () => {
    mocks.titleBar.mockResolvedValue({ status: "ok", data: info() });
    const view = render(<Host />);
    await waitFor(() => expect(document.documentElement.dataset.titlebar).toBe("combined"));
    const title = view.getByTestId("title");

    expect(press(title, 0, 2).defaultPrevented).toBe(true);
    expect(press(title, 1, 1).defaultPrevented).toBe(true);
    expect(press(title, 2, 1).defaultPrevented).toBe(true);
    expect(mocks.titleBarClick.mock.calls).toEqual([["double"], ["middle"], ["secondary"]]);
    // Tauri's maximise-on-double-click never sees them.
    expect(tauriDrag).not.toHaveBeenCalled();

    // A single press still starts Tauri's window drag.
    expect(press(title, 0, 1).defaultPrevented).toBe(false);
    expect(tauriDrag).toHaveBeenCalledTimes(1);

    const menu = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, composed: true, button: 2 });
    title.dispatchEvent(menu);
    expect(menu.defaultPrevented).toBe(true);
  });

  it("leaves controls and non-drag areas alone", async () => {
    mocks.titleBar.mockResolvedValue({ status: "ok", data: info() });
    const view = render(<Host />);
    await waitFor(() => expect(document.documentElement.dataset.titlebar).toBe("combined"));
    for (const id of ["button", "tools"]) {
      const target = view.getByTestId(id);
      expect(press(target, 0, 2).defaultPrevented).toBe(false);
      expect(press(target, 2, 1).defaultPrevented).toBe(false);
      const menu = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, composed: true, button: 2 });
      target.dispatchEvent(menu);
      expect(menu.defaultPrevented).toBe(false);
    }
    expect(mocks.titleBarClick).not.toHaveBeenCalled();
  });

  it("tells the window buttons when the header turns dark or light", async () => {
    const root = document.documentElement;
    root.dataset.theme = "dark";
    mocks.titleBar.mockResolvedValue({ status: "ok", data: info() });
    const view = render(<Host />);
    await waitFor(() => expect(mocks.titleBarScheme.mock.calls).toEqual([[true]]));
    root.dataset.theme = "light";
    await waitFor(() => expect(mocks.titleBarScheme.mock.calls).toEqual([[true], [false]]));
    view.unmount();
    root.dataset.theme = "dark";
    await Promise.resolve();
    expect(mocks.titleBarScheme).toHaveBeenCalledTimes(2);
    delete root.dataset.theme;
  });

  it("stops taking clicks once unmounted", async () => {
    mocks.titleBar.mockResolvedValue({ status: "ok", data: info() });
    const view = render(<Host />);
    await waitFor(() => expect(document.documentElement.dataset.titlebar).toBe("combined"));
    const head = view.getByTestId("head");
    view.unmount();
    document.body.appendChild(head);
    expect(press(head, 0, 2).defaultPrevented).toBe(false);
    expect(mocks.titleBarClick).not.toHaveBeenCalled();
    head.remove();
  });
});
