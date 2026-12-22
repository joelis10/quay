import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { ToastHost, useToast } from "./Toast";

function Trigger({ undo }: { undo?: () => void }) {
  const toast = useToast();
  return (
    <button type="button" onClick={() => toast.show("Hidden from sidebar", undo)}>
      show
    </button>
  );
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Toast", () => {
  it("shows the message and calls Undo, then hides", () => {
    const undo = vi.fn();
    render(
      <ToastHost>
        <Trigger undo={undo} />
      </ToastHost>,
    );
    expect(screen.queryByRole("status")).toBeNull();
    fireEvent.click(screen.getByText("show"));
    const status = screen.getByRole("status");
    expect(status.classList.contains("on")).toBe(true);
    expect(status.textContent).toContain("Hidden from sidebar");
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(undo).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("omits the Undo button when no callback is given", () => {
    render(
      <ToastHost>
        <Trigger />
      </ToastHost>,
    );
    fireEvent.click(screen.getByText("show"));
    expect(screen.getByRole("status").textContent).toBe("Hidden from sidebar");
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });

  it("auto-hides after 5.2 seconds", () => {
    vi.useFakeTimers();
    render(
      <ToastHost>
        <Trigger />
      </ToastHost>,
    );
    fireEvent.click(screen.getByText("show"));
    expect(screen.getByRole("status")).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(5199);
    });
    expect(screen.getByRole("status")).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("restarts the timer when shown again", () => {
    vi.useFakeTimers();
    render(
      <ToastHost>
        <Trigger />
      </ToastHost>,
    );
    fireEvent.click(screen.getByText("show"));
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    fireEvent.click(screen.getByText("show"));
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(screen.getByRole("status")).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(2200);
    });
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("clears its timer on unmount", () => {
    vi.useFakeTimers();
    const clear = vi.spyOn(globalThis, "clearTimeout");
    const { unmount } = render(
      <ToastHost>
        <Trigger />
      </ToastHost>,
    );
    fireEvent.click(screen.getByText("show"));
    unmount();
    expect(clear).toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(6000);
    });
    clear.mockRestore();
  });
});
