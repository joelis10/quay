import {
  useEffect,
  useLayoutEffect,
  useRef,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";

type SidebarPopoverProps = {
  /** The input or row the popover hangs under. */
  anchorRef: RefObject<HTMLElement | null>;
  onClose: () => void;
  className?: string;
  /** Optional ref shared with the field so blur checks can see the portal. */
  panelRef?: RefObject<HTMLDivElement | null>;
  children: ReactNode;
};

/**
 * A list or picker anchored to a sidebar field. It floats in a portal over
 * the sidebar (so opening it never moves the fields below), flips above the
 * anchor when there is no room below, stays inside the window, and closes on
 * a press outside the panel and its anchor. Listeners are cleaned up on
 * unmount.
 */
export function SidebarPopover({
  anchorRef,
  onClose,
  className,
  panelRef,
  children,
}: SidebarPopoverProps) {
  const ownRef = useRef<HTMLDivElement>(null);
  const ref = panelRef ?? ownRef;
  const closeRef = useRef(onClose);

  useEffect(() => {
    closeRef.current = onClose;
  });

  useLayoutEffect(() => {
    const panel = ref.current;
    const anchor = anchorRef.current;
    if (!panel || !anchor) return;
    const place = () => {
      const viewportW = window.innerWidth;
      const viewportH = window.innerHeight;
      const gutter = 8;
      const gap = 6;
      const box = anchor.getBoundingClientRect();
      const width = Math.min(
        Math.max(box.width, 200),
        Math.max(120, viewportW - gutter * 2),
      );
      panel.style.width = `${Math.round(width)}px`;
      panel.style.maxHeight = `${Math.max(120, Math.min(260, viewportH - gutter * 2))}px`;
      const height = panel.getBoundingClientRect().height;
      const left = Math.min(
        Math.max(gutter, box.left),
        Math.max(gutter, viewportW - width - gutter),
      );
      let top = box.bottom + gap;
      if (top + height > viewportH - gutter) {
        const above = box.top - gap - height;
        top = above >= gutter ? above : Math.max(gutter, viewportH - gutter - height);
      }
      panel.style.left = `${Math.round(left)}px`;
      panel.style.top = `${Math.round(top)}px`;
      panel.style.visibility = "visible";
    };
    place();
    window.addEventListener("resize", place);
    // Capture catches scrolls inside the sidebar rail as well as the page.
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  });

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (ref.current?.contains(target)) return;
      if (anchorRef.current?.contains(target)) return;
      closeRef.current();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [anchorRef, ref]);

  const keepFocus = (event: ReactMouseEvent<HTMLDivElement>) => {
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest('button, a, input, select, textarea, [tabindex], [role="button"]')) return;
    // Padding, empty-state text, error lines and scroll areas inside the
    // popover must not take focus from the field's input and blur-close it.
    event.preventDefault();
  };

  return createPortal(
    <div
      ref={ref}
      className={"sidebar-pop" + (className ? ` ${className}` : "")}
      style={{ position: "fixed", top: 0, left: 0, visibility: "hidden" }}
      onMouseDown={keepFocus}
    >
      {children}
    </div>,
    document.body,
  );
}
