import { afterEach, describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";
import { PAGE_IN_MS, PAGE_OUT_MS, PageTransition, usePageLayer } from "./PageTransition";

function Page({ name }: { name: string }) {
  const layer = usePageLayer();
  return (
    <div className="probe" data-layer={layer}>
      {name}
    </div>
  );
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("PageTransition", () => {
  it("mounts the new page at once and fades the old one out inert on top", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(
      <PageTransition pageKey="a">
        <Page name="A" />
      </PageTransition>,
    );
    expect(container.querySelectorAll(".page")).toHaveLength(1);
    expect(container.querySelector(".page-in")).toBeNull();

    rerender(
      <PageTransition pageKey="b">
        <Page name="B" />
      </PageTransition>,
    );
    const outgoing = container.querySelector(".page-out");
    expect(outgoing?.getAttribute("inert")).not.toBeNull();
    expect(outgoing?.getAttribute("aria-hidden")).toBe("true");
    expect(outgoing?.textContent).toBe("A");
    expect(outgoing?.querySelector(".probe")?.getAttribute("data-layer")).toBe("outgoing");
    const live = container.querySelector(".page-in");
    expect(live?.textContent).toBe("B");
    expect(live?.querySelector(".probe")?.getAttribute("data-layer")).toBe("live");
    expect(container.querySelectorAll(".page")).toHaveLength(2);

    act(() => {
      vi.advanceTimersByTime(PAGE_OUT_MS);
    });
    expect(container.querySelector(".page-out")).toBeNull();
    expect(container.querySelectorAll(".page")).toHaveLength(1);

    act(() => {
      vi.advanceTimersByTime(PAGE_IN_MS);
    });
    expect(container.querySelector(".page-in")).toBeNull();
    expect(container.querySelector(".page")?.textContent).toBe("B");
  });

  it("lands on the final page after rapid navigation without stacking animations", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(
      <PageTransition pageKey="a">
        <Page name="A" />
      </PageTransition>,
    );
    rerender(
      <PageTransition pageKey="b">
        <Page name="B" />
      </PageTransition>,
    );
    rerender(
      <PageTransition pageKey="c">
        <Page name="C" />
      </PageTransition>,
    );
    expect(container.querySelectorAll(".page")).toHaveLength(1);
    expect(container.querySelector(".page-out")).toBeNull();
    expect(container.textContent).toBe("C");

    rerender(
      <PageTransition pageKey="d">
        <Page name="D" />
      </PageTransition>,
    );
    expect(container.querySelectorAll(".page")).toHaveLength(1);
    expect(container.textContent).toBe("D");

    act(() => {
      vi.advanceTimersByTime(PAGE_OUT_MS + PAGE_IN_MS + 100);
    });
    expect(container.querySelectorAll(".page")).toHaveLength(1);
    expect(container.querySelector(".page-out")).toBeNull();
    expect(container.querySelector(".page-in")).toBeNull();
    expect(container.textContent).toBe("D");
  });

  it("drops the outgoing page once settled and handles another navigation", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(
      <PageTransition pageKey="a">
        <Page name="A" />
      </PageTransition>,
    );
    rerender(
      <PageTransition pageKey="b">
        <Page name="B" />
      </PageTransition>,
    );
    act(() => {
      vi.advanceTimersByTime(PAGE_IN_MS);
    });
    expect(container.querySelector(".page-out")).toBeNull();

    rerender(
      <PageTransition pageKey="c">
        <Page name="C" />
      </PageTransition>,
    );
    expect(container.querySelector(".page-out")?.textContent).toBe("B");
    expect(container.querySelector(".page-in")?.textContent).toBe("C");
    act(() => {
      vi.advanceTimersByTime(PAGE_OUT_MS + PAGE_IN_MS);
    });
    expect(container.querySelectorAll(".page")).toHaveLength(1);
    expect(container.textContent).toBe("C");
  });

  it("swaps at once with reduced motion", () => {
    vi.useFakeTimers();
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query: string) => ({ matches: query.includes("reduce") }) as MediaQueryList,
    );
    const { container, rerender } = render(
      <PageTransition pageKey="a">
        <Page name="A" />
      </PageTransition>,
    );
    rerender(
      <PageTransition pageKey="b">
        <Page name="B" />
      </PageTransition>,
    );
    expect(container.querySelectorAll(".page")).toHaveLength(1);
    expect(container.querySelector(".page-out")).toBeNull();
    expect(container.querySelector(".page-in")).toBeNull();
    expect(container.textContent).toBe("B");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears its timers on unmount", () => {
    vi.useFakeTimers();
    const { rerender, unmount } = render(
      <PageTransition pageKey="a">
        <Page name="A" />
      </PageTransition>,
    );
    rerender(
      <PageTransition pageKey="b">
        <Page name="B" />
      </PageTransition>,
    );
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
