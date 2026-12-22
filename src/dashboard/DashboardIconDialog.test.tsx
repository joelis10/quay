import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { DASHBOARD_ICONS } from "./icons";
import { DashboardIconDialog } from "./DashboardIconDialog";

function renderDialog(current = "grid") {
  const onPick = vi.fn();
  const onClose = vi.fn();
  const utils = render(
    <DashboardIconDialog current={current} name="Sprint board" onPick={onPick} onClose={onClose} />,
  );
  return { ...utils, onPick, onClose };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("DashboardIconDialog", () => {
  it("shows every icon in a grid and marks and focuses the current one", () => {
    renderDialog("rocket");
    const grid = screen.getByRole("group", { name: "Icons for Sprint board" });
    const buttons = within(grid).getAllByRole("button");
    expect(buttons).toHaveLength(24);
    expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual(
      DASHBOARD_ICONS.map((icon) => icon.label),
    );
    const current = screen.getByRole("button", { name: "Rocket" });
    expect(current.getAttribute("aria-pressed")).toBe("true");
    expect(current.querySelector(".icon-check")).not.toBeNull();
    expect(document.activeElement).toBe(current);
    expect(screen.getByText("Current: Rocket")).toBeTruthy();
  });

  it("moves focus with arrow keys, Home and End and chooses with a click", () => {
    const { onPick } = renderDialog("grid");
    const grid = screen.getByRole("group", { name: "Icons for Sprint board" });
    const gridButton = (id: string) => {
      const button = grid.querySelector<HTMLButtonElement>(`[data-icon="${id}"]`);
      if (!button) throw new Error(`missing icon ${id}`);
      return button;
    };
    expect(document.activeElement).toBe(gridButton("grid"));

    fireEvent.keyDown(grid, { key: "ArrowRight" });
    expect(document.activeElement).toBe(gridButton("inbox"));
    fireEvent.keyDown(grid, { key: "ArrowDown" });
    expect(document.activeElement).toBe(gridButton("users"));
    fireEvent.keyDown(grid, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(gridButton("list"));
    fireEvent.keyDown(grid, { key: "ArrowUp" });
    expect(document.activeElement).toBe(gridButton("grid"));
    fireEvent.keyDown(grid, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(gridButton("target"));
    fireEvent.keyDown(grid, { key: "Home" });
    expect(document.activeElement).toBe(gridButton("grid"));
    fireEvent.keyDown(grid, { key: "End" });
    expect(document.activeElement).toBe(gridButton("target"));

    fireEvent.click(gridButton("target"));
    expect(onPick).toHaveBeenCalledWith("target");
  });

  it("closes on Escape and Cancel without choosing", () => {
    const { onPick, onClose } = renderDialog();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(onPick).not.toHaveBeenCalled();
  });

  it("returns focus to the fallback when the control that opened it has gone", () => {
    const opener = document.createElement("button");
    const fallback = document.createElement("button");
    document.body.append(opener, fallback);
    opener.focus();
    const { unmount } = render(
      <DashboardIconDialog
        current="grid"
        name="Sprint board"
        onPick={() => {}}
        onClose={() => {}}
        returnFocusTo={() => fallback}
      />,
    );
    opener.remove();
    unmount();
    expect(document.activeElement).toBe(fallback);
    fallback.remove();
  });
});
