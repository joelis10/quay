import { useLayoutEffect, type RefObject } from "react";

/** Height of one grid row in `.dash.masonry`, in pixels. */
export const MASONRY_ROW = 1;
/** Vertical space between panels, in pixels. */
export const MASONRY_GAP = 16;

/** Grid rows a panel of this height needs, including the gap below it. */
export function masonrySpan(height: number): number {
  return Math.max(1, Math.ceil((height + MASONRY_GAP) / MASONRY_ROW));
}

/**
 * Packs the grid's children like masonry: each panel keeps its column span
 * but takes only as many small rows as its content needs, so a short panel
 * no longer stretches to match its neighbour and the next one moves up
 * into the space. Spans follow content size changes.
 */
export function useMasonry(ref: RefObject<HTMLElement | null>, key: unknown): void {
  useLayoutEffect(() => {
    const grid = ref.current;
    if (!grid) return;
    const place = (item: HTMLElement) => {
      // Measure the panel itself; its own height never depends on its span.
      const span = String(masonrySpan(item.getBoundingClientRect().height));
      if (item.dataset.span !== span) {
        item.dataset.span = span;
        item.style.gridRowEnd = `span ${span}`;
      }
    };
    const items = () => [...grid.children].filter((child): child is HTMLElement => child instanceof HTMLElement);
    items().forEach(place);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) if (entry.target instanceof HTMLElement) place(entry.target);
    });
    items().forEach((item) => observer.observe(item));
    return () => observer.disconnect();
  }, [ref, key]);
}
