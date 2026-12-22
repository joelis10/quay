import { describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { useRef, useState } from "react";
import { Menu } from "./Menu";

function Harness({ firstDisabled }: { firstDisabled: boolean }) {
  const [open, setOpen] = useState(true);
  const triggerRef = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button ref={triggerRef} type="button" onClick={() => setOpen(true)}>
        Open
      </button>
      <Menu
        open={open}
        onClose={() => setOpen(false)}
        triggerRef={triggerRef}
        label="Things"
      >
        <button type="button" role="menuitem" disabled={firstDisabled}>
          First
        </button>
        <button type="button" role="menuitem">
          Second
        </button>
      </Menu>
    </>
  );
}

describe("Menu", () => {
  it("moves focus on when the focused item becomes disabled, and Escape still closes it", () => {
    const { rerender } = render(<Harness firstDisabled={false} />);
    expect(document.activeElement?.textContent).toBe("First");
    // A disabled button drops focus to the page, as WebKit does.
    rerender(<Harness firstDisabled />);
    (document.activeElement as HTMLElement | null)?.blur();
    rerender(<Harness firstDisabled />);
    expect(document.activeElement?.textContent).toBe("Second");

    (document.activeElement as HTMLElement | null)?.blur();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByRole("menuitem", { name: "Second" })).toBeNull();
    expect(document.activeElement?.textContent).toBe("Open");
  });
});
