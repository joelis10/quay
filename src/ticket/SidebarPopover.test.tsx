import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { SidebarPopover } from "./SidebarPopover";

function domRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

function setup(anchorBox: DOMRect, panelHeight: number, onClose = vi.fn()) {
  const original = HTMLElement.prototype.getBoundingClientRect;
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    if (this.classList.contains("sidebar-pop")) return domRect(0, 0, 200, panelHeight);
    if (this.classList.contains("anchor")) return anchorBox;
    return domRect(0, 0, 0, 0);
  };
  const restore = () => {
    HTMLElement.prototype.getBoundingClientRect = original;
  };
  function Harness() {
    const anchorRef = useRef<HTMLButtonElement>(null);
    return (
      <>
        <button ref={anchorRef} type="button" className="anchor">
          Anchor
        </button>
        <SidebarPopover anchorRef={anchorRef} onClose={onClose}>
          <ul role="listbox" aria-label="Options">
            <li role="presentation">One</li>
          </ul>
          <button type="button">Pick</button>
        </SidebarPopover>
      </>
    );
  }
  const rendered = render(<Harness />);
  return { ...rendered, restore, onClose };
}

describe("SidebarPopover", () => {
  it("places below the anchor, clamps inside the window and closes on an outside press only while mounted", () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 400 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 500 });
    const { restore, onClose, unmount } = setup(domRect(350, 100, 120, 30), 90);
    try {
      const panel = document.querySelector<HTMLElement>(".sidebar-pop");
      expect(panel?.style.left).toBe("192px");
      expect(panel?.style.top).toBe("136px");
      expect(panel?.style.visibility).toBe("visible");
      expect(panel?.style.width).toBe("200px");

      // A press inside the panel doesn't close it.
      fireEvent.pointerDown(screen.getByRole("listbox"));
      expect(onClose).not.toHaveBeenCalled();
      // A press outside does.
      fireEvent.pointerDown(document.body);
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      restore();
    }
    onClose.mockClear();
    unmount();
    fireEvent.pointerDown(document.body);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("prevents focus loss from presses on non-interactive popover padding", () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 400 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 500 });
    const { restore, unmount } = setup(domRect(50, 100, 120, 30), 90);
    try {
      const panel = document.querySelector<HTMLElement>(".sidebar-pop");
      expect(panel).not.toBeNull();
      expect(fireEvent.mouseDown(panel as HTMLElement)).toBe(false);
      expect(fireEvent.mouseDown(screen.getByText("One"))).toBe(false);
      // Interactive controls keep their usual behaviour.
      expect(fireEvent.mouseDown(screen.getByRole("button", { name: "Pick" }))).toBe(true);
    } finally {
      restore();
      unmount();
    }
  });

  it("flips above the anchor when there is no room below", () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 800 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 600 });
    const { restore, unmount } = setup(domRect(100, 500, 150, 30), 120);
    try {
      const panel = document.querySelector<HTMLElement>(".sidebar-pop");
      expect(panel?.style.left).toBe("100px");
      expect(panel?.style.width).toBe("200px");
      // 6px gap, flipped above: 500 - 6 - 120 = 374.
      expect(panel?.style.top).toBe("374px");
    } finally {
      restore();
      unmount();
    }
  });

  it("stays inside the window when neither below nor above fits", () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 800 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 300 });
    const { restore, unmount } = setup(domRect(100, 140, 150, 30), 260);
    try {
      const panel = document.querySelector<HTMLElement>(".sidebar-pop");
      expect(panel?.style.maxHeight).toBe("260px");
      expect(panel?.style.top).toBe("32px");
    } finally {
      restore();
      unmount();
    }
  });
});
