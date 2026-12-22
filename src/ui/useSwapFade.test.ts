import { afterEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { SWAP_IN_MS, SWAP_OUT_MS, swapClass, useSwapFade } from "./useSwapFade";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("useSwapFade", () => {
  it("doesn't animate the first render", () => {
    const { result } = renderHook(() => useSwapFade("Open", "Open"));
    expect(result.current).toEqual({ shown: "Open", phase: "" });
  });

  it("keeps the old value while it fades out, then shows the new one fading in", () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook(({ value }) => useSwapFade(value, value), {
      initialProps: { value: "Open" },
    });
    rerender({ value: "In progress" });
    expect(result.current).toEqual({ shown: "Open", phase: "out" });
    act(() => vi.advanceTimersByTime(SWAP_OUT_MS));
    expect(result.current).toEqual({ shown: "In progress", phase: "in" });
    act(() => vi.advanceTimersByTime(SWAP_IN_MS));
    expect(result.current).toEqual({ shown: "In progress", phase: "" });
  });

  it("ignores changes that keep the same signature", () => {
    const { result, rerender } = renderHook(({ value }) => useSwapFade(value, value.id), {
      initialProps: { value: { id: "1", name: "Open" } },
    });
    rerender({ value: { id: "1", name: "Open" } });
    expect(result.current.phase).toBe("");
  });

  it("lands on the latest value when it changes again mid-fade", () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook(({ value }) => useSwapFade(value, value), {
      initialProps: { value: "Open" },
    });
    rerender({ value: "In progress" });
    rerender({ value: "Done" });
    expect(result.current).toEqual({ shown: "Open", phase: "out" });
    act(() => vi.advanceTimersByTime(SWAP_OUT_MS));
    expect(result.current.shown).toBe("Done");
  });

  it("swaps at once with reduced motion", () => {
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query: string) => ({ matches: query.includes("reduce") }) as MediaQueryList,
    );
    const { result, rerender } = renderHook(({ value }) => useSwapFade(value, value), {
      initialProps: { value: "Open" },
    });
    rerender({ value: "Done" });
    expect(result.current).toEqual({ shown: "Done", phase: "" });
  });

  it("builds the class names", () => {
    expect(swapClass("")).toBe("");
    expect(swapClass("out")).toBe(" swap-out");
  });
});
