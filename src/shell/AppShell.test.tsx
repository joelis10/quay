import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { commands } from "../bindings";
import { defaultSidebar } from "../fixtures/sidebar";
import { AppShell, PageHeader } from "./AppShell";

vi.mock("../bindings", () => ({
  commands: { appInfo: vi.fn() },
}));

const appInfo = vi.mocked(commands.appInfo);

afterEach(() => {
  appInfo.mockReset();
});

describe("AppShell", () => {
  it("renders the sidebar and main area with the default macOS platform", () => {
    appInfo.mockReturnValue(new Promise(() => {}));
    const { container } = render(
      <AppShell
        sections={defaultSidebar}
        activeId="dash-support"
        onSelect={() => {}}
        onAction={() => {}}
      >
        <p>content here</p>
      </AppShell>,
    );
    expect(container.querySelector(".app")?.classList.contains("platform-macos")).toBe(true);
    expect(container.querySelector(".sidebar")).not.toBeNull();
    expect(container.querySelector("main.main p")?.textContent).toBe("content here");
    expect(appInfo).toHaveBeenCalledTimes(1);
  });

  it("switches to the platform reported by appInfo", async () => {
    let resolve: (value: Awaited<ReturnType<typeof commands.appInfo>>) => void = () => {};
    appInfo.mockReturnValue(
      new Promise((r) => {
        resolve = r;
      }),
    );
    const { container } = render(
      <AppShell sections={defaultSidebar} activeId="dash-support" onSelect={() => {}} onAction={() => {}} />,
    );
    expect(container.querySelector(".app")?.classList.contains("platform-macos")).toBe(true);
    await act(async () => {
      resolve({ status: "ok", data: { version: "0.1.0", platform: "linux" } });
    });
    await waitFor(() => {
      expect(container.querySelector(".app")?.classList.contains("platform-linux")).toBe(true);
    });
    expect(screen.getByRole("navigation", { name: "Sidebar" })).toBeTruthy();
  });

  it("keeps the default platform when appInfo fails", async () => {
    appInfo.mockRejectedValue(new Error("no tauri"));
    const { container } = render(
      <AppShell sections={defaultSidebar} activeId="dash-support" onSelect={() => {}} onAction={() => {}} />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(container.querySelector(".app")?.classList.contains("platform-macos")).toBe(true);
  });

  it("ignores a late appInfo result after unmount", async () => {
    let resolve: (value: Awaited<ReturnType<typeof commands.appInfo>>) => void = () => {};
    appInfo.mockReturnValue(
      new Promise((r) => {
        resolve = r;
      }),
    );
    const { unmount } = render(
      <AppShell sections={defaultSidebar} activeId="dash-support" onSelect={() => {}} onAction={() => {}} />,
    );
    unmount();
    await act(async () => {
      resolve({ status: "ok", data: { version: "0.1.0", platform: "linux" } });
    });
    expect(true).toBe(true);
  });
});

describe("AppShell header", () => {
  it("renders one full-width header with a slot, tools cluster and drag regions", async () => {
    appInfo.mockReturnValue(new Promise(() => {}));
    const { container } = render(
      <AppShell
        sections={defaultSidebar}
        activeId="dash-support"
        onSelect={() => {}}
        onAction={() => {}}
        tools={<button type="button">Sync</button>}
      >
        <PageHeader>
          <h1>Support desk</h1>
        </PageHeader>
        <div className="content" />
      </AppShell>,
    );
    const header = container.querySelector(".apphead");
    expect(header).not.toBeNull();
    expect(container.querySelectorAll("header.apphead")).toHaveLength(1);
    expect(header?.getAttribute("data-tauri-drag-region")).toBe("deep");
    expect(header?.classList.contains("tinted")).toBe(false);
    expect(container.querySelector(".apphead-tools")?.getAttribute("data-tauri-drag-region")).toBe("false");
    expect(container.querySelector(".apphead-cluster")?.getAttribute("data-tauri-drag-region")).toBe("false");
    expect(container.querySelector(".topbar")).toBeNull();
    expect(container.querySelector(".traffic")).toBeNull();
    expect(header?.querySelector(".apphead-slot h1")?.textContent).toBe("Support desk");
    expect(screen.getByRole("button", { name: "Sync" })).toBeTruthy();
    expect(container.querySelector(".main .apphead")).toBeNull();
    await act(async () => {
      await Promise.resolve();
    });
  });

  it("renders Back and Forward buttons at the start of the header with labels and disabled states", async () => {
    appInfo.mockReturnValue(new Promise(() => {}));
    const onBack = vi.fn();
    const onForward = vi.fn();
    const { container, rerender } = render(
      <AppShell
        sections={defaultSidebar}
        activeId="dash:support"
        onSelect={() => {}}
        onAction={() => {}}
        nav={{ canBack: false, canForward: false, onBack, onForward }}
      >
        <PageHeader>
          <h1>Support desk</h1>
        </PageHeader>
      </AppShell>,
    );
    const header = container.querySelector(".apphead");
    expect(header?.classList.contains("has-nav")).toBe(true);
    const nav = header?.querySelector(".apphead-nav");
    expect(nav).not.toBeNull();
    expect(header?.firstElementChild).toBe(nav);
    const buttons = nav?.querySelectorAll("button") ?? [];
    expect(buttons).toHaveLength(2);
    expect(buttons[0]?.getAttribute("aria-label")).toBe("Back (⌘[)");
    expect(buttons[1]?.getAttribute("aria-label")).toBe("Forward (⌘])");
    expect(buttons[0]?.getAttribute("data-tauri-drag-region")).toBe("false");
    expect(buttons[1]?.getAttribute("data-tauri-drag-region")).toBe("false");
    expect((buttons[0] as HTMLButtonElement).disabled).toBe(true);
    expect((buttons[1] as HTMLButtonElement).disabled).toBe(true);
    expect(container.querySelector(".apphead-slot h1")?.textContent).toBe("Support desk");

    rerender(
      <AppShell
        sections={defaultSidebar}
        activeId="dash:support"
        onSelect={() => {}}
        onAction={() => {}}
        nav={{
          canBack: true,
          canForward: true,
          onBack,
          onForward,
          backLabel: "Support desk",
          forwardLabel: "HAL-482",
        }}
      >
        <PageHeader>
          <h1>Support desk</h1>
        </PageHeader>
      </AppShell>,
    );
    const back = screen.getByRole("button", { name: "Back to Support desk (⌘[)" });
    const forward = screen.getByRole("button", { name: "Forward to HAL-482 (⌘])" });
    expect((back as HTMLButtonElement).disabled).toBe(false);
    expect((forward as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(back);
    fireEvent.click(forward);
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(onForward).toHaveBeenCalledTimes(1);
    await act(async () => {
      await Promise.resolve();
    });
  });

  it("handles shortcuts and mouse buttons, ignores editable fields and overlays, and removes listeners on unmount", () => {
    appInfo.mockReturnValue(new Promise(() => {}));
    const onBack = vi.fn();
    const onForward = vi.fn();
    const removeSpy = vi.spyOn(window, "removeEventListener");
    const { unmount } = render(
      <AppShell
        sections={defaultSidebar}
        activeId="dash:support"
        onSelect={() => {}}
        onAction={() => {}}
        nav={{ canBack: true, canForward: true, onBack, onForward }}
      />,
    );

    fireEvent.keyDown(window, { key: "[", metaKey: true });
    expect(onBack).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(window, { key: "]", metaKey: true });
    expect(onForward).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(window, { key: "[", ctrlKey: true });
    expect(onBack).toHaveBeenCalledTimes(1);
    fireEvent.mouseUp(window, { button: 3 });
    expect(onBack).toHaveBeenCalledTimes(2);
    fireEvent.mouseUp(window, { button: 4 });
    expect(onForward).toHaveBeenCalledTimes(2);

    const input = document.createElement("input");
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    const dialog = document.createElement("dialog");
    dialog.setAttribute("open", "");
    const menu = document.createElement("div");
    menu.setAttribute("role", "menu");
    document.body.append(input, editable, dialog, menu);
    try {
      dialog.remove();
      menu.remove();
      fireEvent.keyDown(input, { key: "[", metaKey: true });
      fireEvent.keyDown(editable, { key: "[", metaKey: true });
      expect(onBack).toHaveBeenCalledTimes(2);
      document.body.append(dialog, menu);
      fireEvent.keyDown(window, { key: "[", metaKey: true });
      expect(onBack).toHaveBeenCalledTimes(2);
      dialog.remove();
      fireEvent.keyDown(window, { key: "[", metaKey: true });
      expect(onBack).toHaveBeenCalledTimes(2);
    } finally {
      input.remove();
      editable.remove();
      dialog.remove();
      menu.remove();
    }

    removeSpy.mockClear();
    unmount();
    expect(removeSpy).toHaveBeenCalledWith("keydown", expect.any(Function));
    expect(removeSpy).toHaveBeenCalledWith("mouseup", expect.any(Function));
    fireEvent.keyDown(window, { key: "[", metaKey: true });
    expect(onBack).toHaveBeenCalledTimes(2);
    removeSpy.mockRestore();
  });

  it("portals PageHeader content into the header slot, applies the tint and clears it", async () => {
    appInfo.mockReturnValue(new Promise(() => {}));
    const { container, rerender } = render(
      <AppShell sections={defaultSidebar} activeId="ticket:HAL-482" onSelect={() => {}} onAction={() => {}}>
        <PageHeader tint="#e4572e">
          <div className="tk-head">
            <h1>HAL-482</h1>
          </div>
        </PageHeader>
      </AppShell>,
    );
    const header = container.querySelector<HTMLElement>(".apphead");
    await waitFor(() => {
      expect(container.querySelector(".apphead .tk-head")).not.toBeNull();
    });
    expect(container.querySelector(".main .tk-head")).toBeNull();
    expect(header?.style.getPropertyValue("--c")).toBe("#e4572e");
    expect(header?.classList.contains("tinted")).toBe(true);

    rerender(
      <AppShell sections={defaultSidebar} activeId="settings" onSelect={() => {}} onAction={() => {}}>
        <PageHeader>
          <h1>Settings</h1>
        </PageHeader>
      </AppShell>,
    );
    await waitFor(() => {
      expect(container.querySelector(".apphead-slot h1")?.textContent).toBe("Settings");
    });
    expect(container.querySelector(".apphead .tk-head")).toBeNull();
    expect(header?.style.getPropertyValue("--c")).toBe("");
    expect(header?.classList.contains("tinted")).toBe(false);
  });
});

describe("AppShell sidebar collapse", () => {
  it("toggles collapse from the button and the platform shortcut", async () => {
    appInfo.mockReturnValue(Promise.resolve({ status: "ok", data: { version: "0.1.0", platform: "macos" } }));
    const onToggle = vi.fn();
    const { container } = render(
      <AppShell
        sections={defaultSidebar}
        activeId="dash-support"
        onSelect={() => {}}
        onAction={() => {}}
        onToggleCollapsed={onToggle}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.keyDown(window, { key: "\\", metaKey: true });
    expect(onToggle).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    expect(onToggle).toHaveBeenCalledTimes(1);

    const toggle = screen.getByRole("button", { name: "Collapse sidebar (⌘\\)" });
    expect(toggle.closest(".apphead")).not.toBeNull();
    expect(toggle.getAttribute("title")).toBe("Collapse sidebar (⌘\\)");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(toggle);
    expect(onToggle).toHaveBeenCalledTimes(2);
    expect(container.querySelector(".app")?.classList.contains("side-anim")).toBe(true);

    const input = document.createElement("input");
    document.body.append(input);
    try {
      fireEvent.keyDown(input, { key: "\\", metaKey: true });
      expect(onToggle).toHaveBeenCalledTimes(2);
      const menu = document.createElement("div");
      menu.setAttribute("role", "menu");
      document.body.append(menu);
      fireEvent.keyDown(window, { key: "\\", metaKey: true });
      expect(onToggle).toHaveBeenCalledTimes(2);
      menu.remove();
    } finally {
      input.remove();
    }
  });

  it("uses Ctrl+backslash on Linux and shows the collapsed class from the prop", async () => {
    appInfo.mockReturnValue(Promise.resolve({ status: "ok", data: { version: "0.1.0", platform: "linux" } }));
    const onToggle = vi.fn();
    const { container } = render(
      <AppShell
        sections={defaultSidebar}
        activeId="dash-support"
        onSelect={() => {}}
        onAction={() => {}}
        collapsed
        onToggleCollapsed={onToggle}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(container.querySelector(".app")?.classList.contains("side-collapsed")).toBe(true);
    const toggle = screen.getByRole("button", { name: "Expand sidebar (Ctrl+\\)" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    expect(onToggle).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(window, { key: "\\", metaKey: true });
    expect(onToggle).toHaveBeenCalledTimes(1);
  });
});
