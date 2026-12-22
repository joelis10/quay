import { act, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useStuckHeader } from "./useStuckHeader";

type Callback = (entries: Partial<IntersectionObserverEntry>[]) => void;

let lastCallback: Callback | null = null;
let lastRoot: Element | Document | null | undefined;
const disconnect = vi.fn();

class FakeObserver {
  constructor(callback: Callback, options?: IntersectionObserverInit) {
    lastCallback = callback;
    lastRoot = options?.root;
  }
  observe() {}
  disconnect() {
    disconnect();
  }
}

function Probe() {
  const [ref, stuck] = useStuckHeader<HTMLDivElement>();
  return (
    <div className="content">
      <div ref={ref} />
      <div data-testid="card" className={stuck ? "header-stuck" : ""} />
    </div>
  );
}

function fire(isIntersecting: boolean, top: number) {
  act(() => {
    lastCallback?.([
      {
        isIntersecting,
        boundingClientRect: { top } as DOMRectReadOnly,
        rootBounds: { top: 91 } as DOMRectReadOnly,
      },
    ]);
  });
}

describe("useStuckHeader", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    lastCallback = null;
    disconnect.mockClear();
  });

  it("is stuck only once the marker has scrolled above the scroller", () => {
    vi.stubGlobal("IntersectionObserver", FakeObserver);
    const { getByTestId, container, unmount } = render(<Probe />);
    expect(lastRoot).toBe(container.querySelector(".content"));
    const card = getByTestId("card");
    expect(card.className).toBe("");

    fire(false, 40);
    expect(card.className).toBe("header-stuck");

    fire(true, 120);
    expect(card.className).toBe("");

    // Out of view below the scroller (not scrolled past): not stuck.
    fire(false, 900);
    expect(card.className).toBe("");

    unmount();
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it("stays unstuck without IntersectionObserver", () => {
    vi.stubGlobal("IntersectionObserver", undefined);
    const { getByTestId } = render(<Probe />);
    expect(getByTestId("card").className).toBe("");
  });
});
