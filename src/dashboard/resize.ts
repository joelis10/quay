import type { PanelWidth } from "../bindings";

export const PANEL_HEIGHT_MIN = 160;
export const PANEL_HEIGHT_MAX = 1200;
export const PANEL_HEIGHT_STEP = 40;
export const GRID_GAP = 16;

export const PANEL_WIDTHS: { value: PanelWidth; columns: number; label: string }[] = [
  { value: "third", columns: 4, label: "⅓" },
  { value: "half", columns: 6, label: "½" },
  { value: "twoThirds", columns: 8, label: "⅔" },
  { value: "full", columns: 12, label: "Full" },
];

export function widthLabel(width: PanelWidth): string {
  return PANEL_WIDTHS.find((option) => option.value === width)?.label ?? "Full";
}

export function widthColumns(width: PanelWidth): number {
  return PANEL_WIDTHS.find((option) => option.value === width)?.columns ?? 12;
}

/** Pixel width of a 12-column span, gaps included. */
export function spanWidthPx(columns: number, gridWidth: number, gap = GRID_GAP): number {
  if (gridWidth <= 0) return 0;
  const column = (gridWidth - gap * 11) / 12;
  return Math.max(1, columns * column + (columns - 1) * gap);
}

/** Nearest grid width for a dragged pixel width. */
export function snapWidthFromPx(px: number, gridWidth: number, gap = GRID_GAP): PanelWidth {
  let best = PANEL_WIDTHS[0] as (typeof PANEL_WIDTHS)[number];
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const option of PANEL_WIDTHS) {
    const distance = Math.abs(px - spanWidthPx(option.columns, gridWidth, gap));
    if (distance < bestDistance) {
      best = option;
      bestDistance = distance;
    }
  }
  return best.value;
}

/** Steps through the grid widths; null when already at the end. */
export function stepWidth(width: PanelWidth, delta: -1 | 1): PanelWidth | null {
  const index = PANEL_WIDTHS.findIndex((option) => option.value === width);
  const next = index + delta;
  if (index < 0 || next < 0 || next >= PANEL_WIDTHS.length) return null;
  return (PANEL_WIDTHS[next] as (typeof PANEL_WIDTHS)[number]).value;
}

/** Clamps and snaps a height in pixels to the resize step. */
export function snapHeight(px: number): number {
  const clamped = Math.min(PANEL_HEIGHT_MAX, Math.max(PANEL_HEIGHT_MIN, px));
  const steps = Math.round(clamped / PANEL_HEIGHT_STEP);
  return Math.min(PANEL_HEIGHT_MAX, Math.max(PANEL_HEIGHT_MIN, steps * PANEL_HEIGHT_STEP));
}

export function stepHeight(current: number, delta: -1 | 1): number {
  return snapHeight(current + delta * PANEL_HEIGHT_STEP);
}
