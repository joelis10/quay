import {
  useEffect,
  useLayoutEffect,
  useRef,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import "../styles/quickActions.css";

export type FloatingPanelProps = {
  /** Element the panel hangs off (a menu button, pot, etc.). */
  anchor: HTMLElement | null;
  /** Opens at this viewport point instead of below the anchor (a right-click). */
  at?: { x: number; y: number } | null;
  label: string;
  onClose: () => void;
  className?: string;
  children: ReactNode;
};

/**
 * A small popover anchored to an element. Positioned fixed inside the
 * viewport, closes on Escape or a press outside, and cleans up listeners on
 * unmount.
 */
export function FloatingPanel({ anchor, at = null, label, onClose, className, children }: FloatingPanelProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);

  useEffect(() => {
    closeRef.current = onClose;
  });

  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    const place = () => {
      const box = panel.getBoundingClientRect();
      const viewportW = window.innerWidth;
      const viewportH = window.innerHeight;
      const anchorBox = anchor?.getBoundingClientRect();
      let left = at ? at.x : anchorBox ? anchorBox.left : (viewportW - box.width) / 2;
      let top = at ? at.y : anchorBox ? anchorBox.bottom + 6 : (viewportH - box.height) / 2;
      left = Math.max(8, Math.min(left, Math.max(8, viewportW - box.width - 8)));
      if (top + box.height > viewportH - 8) {
        top = at
          ? Math.max(8, at.y - box.height)
          : anchorBox
            ? Math.max(8, anchorBox.top - box.height - 6)
            : Math.max(8, viewportH - box.height - 8);
      }
      panel.style.left = `${left}px`;
      panel.style.top = `${Math.max(8, top)}px`;
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [anchor, at]);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (panelRef.current?.contains(target)) return;
      if (anchor?.contains(target)) return;
      closeRef.current();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      closeRef.current();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [anchor]);

  return createPortal(
    <div
      ref={panelRef}
      className={"floating-panel" + (className ? ` ${className}` : "")}
      role="dialog"
      aria-label={label}
      style={{ position: "fixed", top: 0, left: 0 }}
    >
      {children}
    </div>,
    document.body,
  );
}
