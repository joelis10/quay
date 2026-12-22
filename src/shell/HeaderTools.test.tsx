import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { BellButton, DndButton } from "./HeaderTools";

describe("BellButton", () => {
  it("hides the badge at zero", () => {
    const { container } = render(<BellButton count={0} onClick={() => {}} />);
    expect(container.querySelector(".dot")).toBeNull();
    expect(screen.getByTitle("Notifications")).toBeTruthy();
    expect(container.querySelector("button.bell")?.classList.contains("icon")).toBe(true);
    expect(container.querySelector("button.bell")?.classList.contains("sm")).toBe(true);
  });

  it("shows the count up to 99 and caps at 99+", () => {
    const { container, rerender } = render(<BellButton count={3} onClick={() => {}} />);
    expect(container.querySelector(".dot")?.textContent).toBe("3");
    rerender(<BellButton count={99} onClick={() => {}} />);
    expect(container.querySelector(".dot")?.textContent).toBe("99");
    rerender(<BellButton count={150} onClick={() => {}} />);
    expect(container.querySelector(".dot")?.textContent).toBe("99+");
  });

  it("calls onClick", () => {
    const onClick = vi.fn();
    render(<BellButton count={3} onClick={onClick} />);
    fireEvent.click(screen.getByTitle("Notifications"));
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});

describe("DndButton", () => {
  it("shows only the moon icon when off and toggles", () => {
    const onToggle = vi.fn();
    const { container, rerender } = render(<DndButton on={false} onToggle={onToggle} />);
    const button = screen.getByTitle("Do not disturb");
    expect(button.getAttribute("aria-pressed")).toBe("false");
    expect(button.classList.contains("icon")).toBe(true);
    expect(button.classList.contains("sm")).toBe(true);
    expect(button.textContent).toBe("");
    expect(container.querySelector("svg.ico")).not.toBeNull();

    fireEvent.click(button);
    expect(onToggle).toHaveBeenCalledTimes(1);

    rerender(<DndButton on onToggle={onToggle} />);
    expect(button.getAttribute("aria-pressed")).toBe("true");
    expect(button.classList.contains("icon")).toBe(false);
    expect(button.textContent).toBe("Do not disturb");
  });
});
