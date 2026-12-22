import { afterEach, describe, expect, it, vi } from "vitest";
import { applyTheme } from "./theme";

type ChangeListener = (event: MediaQueryListEvent) => void;

const originalMatchMedia = window.matchMedia;

function mockMatchMedia(matches: boolean) {
  let listener: ChangeListener | null = null;
  const mql = {
    matches,
    media: "(prefers-color-scheme: dark)",
    addEventListener: vi.fn((_type: string, fn: ChangeListener) => {
      listener = fn;
    }),
    removeEventListener: vi.fn((_type: string, fn: ChangeListener) => {
      if (listener === fn) listener = null;
    }),
  };
  const factory = vi.fn(() => mql as unknown as MediaQueryList);
  Object.defineProperty(window, "matchMedia", { writable: true, configurable: true, value: factory });
  return {
    mql,
    factory,
    fire(next: boolean) {
      mql.matches = next;
      listener?.({ matches: next } as MediaQueryListEvent);
    },
  };
}

afterEach(() => {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: originalMatchMedia,
  });
  delete document.documentElement.dataset.theme;
});

describe("applyTheme", () => {
  it("sets light and dark directly", () => {
    applyTheme("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
    applyTheme("light");
    expect(document.documentElement.dataset.theme).toBe("light");
  });

  it("follows the system preference live and cleans up", () => {
    const media = mockMatchMedia(false);
    const cleanup = applyTheme("system");
    expect(media.factory).toHaveBeenCalledWith("(prefers-color-scheme: dark)");
    expect(document.documentElement.dataset.theme).toBe("light");

    media.fire(true);
    expect(document.documentElement.dataset.theme).toBe("dark");

    media.fire(false);
    expect(document.documentElement.dataset.theme).toBe("light");

    cleanup();
    expect(media.mql.removeEventListener).toHaveBeenCalledTimes(1);
    media.fire(true);
    expect(document.documentElement.dataset.theme).toBe("light");
  });

  it("starts dark when the system prefers dark", () => {
    mockMatchMedia(true);
    const cleanup = applyTheme("system");
    expect(document.documentElement.dataset.theme).toBe("dark");
    cleanup();
  });
});
