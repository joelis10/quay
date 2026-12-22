export const IMAGE_WIDTH_STEPS = [25, 50, 75, 100] as const;
/** A new image never defaults taller than this at the composer's current width. */
export const IMAGE_DEFAULT_MAX_HEIGHT = 360;

export function roundPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 10) / 10;
}

export function formatPercent(value: number): string {
  return String(roundPercent(value));
}

export function normaliseImageWidthPct(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (value <= 0 || value > 100) return null;
  return Math.max(0.1, roundPercent(value));
}

function naturalPercent(naturalWidth: number, contentWidth: number): number | null {
  if (!(naturalWidth > 0) || !(contentWidth > 0)) return null;
  return (naturalWidth / contentWidth) * 100;
}

/** Real natural-width percentage, capped at the composer width and rounded to one decimal. */
export function naturalImageWidthPct(naturalWidth: number, contentWidth: number): number {
  const raw = naturalPercent(naturalWidth, contentWidth);
  if (raw === null) return 100;
  if (raw >= 100) return 100;
  return Math.max(0.1, roundPercent(raw));
}

/** Largest quarter step that fits inside the natural width and 360px tall, or the natural width itself below 25%. */
export function defaultImageWidthPct(
  naturalWidth: number,
  contentWidth: number,
  naturalHeight = 0,
): number {
  const raw = naturalPercent(naturalWidth, contentWidth);
  if (raw === null) return 25;
  if (raw < 25) return naturalImageWidthPct(naturalWidth, contentWidth);
  // At step s% the width is (s / 100) * contentWidth and the height is that
  // times naturalHeight / naturalWidth. Solve for the largest s that keeps
  // the height at most 360px.
  const heightLimitPct =
    naturalHeight > 0 && contentWidth > 0
      ? (IMAGE_DEFAULT_MAX_HEIGHT * naturalWidth * 100) / (naturalHeight * contentWidth)
      : Number.POSITIVE_INFINITY;
  let chosen = 25;
  for (const step of IMAGE_WIDTH_STEPS) {
    if (step <= raw + 0.0001 && step <= heightLimitPct + 0.0001) chosen = step;
  }
  return chosen;
}

/** Largest width an image may have: its natural width, capped at 100% of the composer. */
export function maxImageWidthPct(naturalWidth: number, contentWidth: number): number {
  const raw = naturalPercent(naturalWidth, contentWidth);
  if (raw === null) return 100;
  return Math.min(100, Math.max(0.1, roundPercent(raw)));
}

/**
 * Widths the user can choose: every quarter step that does not exceed the
 * natural width, plus the natural width itself as the maximum. Images
 * narrower than 25% have only their natural width.
 */
export function allowedImageWidths(naturalWidth: number, contentWidth: number): number[] {
  const raw = naturalPercent(naturalWidth, contentWidth);
  if (raw === null) return [...IMAGE_WIDTH_STEPS];
  const max = maxImageWidthPct(naturalWidth, contentWidth);
  const allowed: number[] = [];
  for (const step of IMAGE_WIDTH_STEPS) {
    if (step <= raw + 0.0001 && step <= max + 0.0001) allowed.push(step);
  }
  if (!allowed.some((value) => Math.abs(value - max) < 0.0001)) allowed.push(max);
  allowed.sort((a, b) => a - b);
  return allowed;
}

export function nearestAllowedWidth(value: number, allowed: readonly number[]): number {
  if (allowed.length === 0) return value;
  let best = allowed[0] ?? value;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const candidate of allowed) {
    const distance = Math.abs(candidate - value);
    if (distance < bestDistance - 0.000001) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best;
}

export function clampToAllowedWidth(value: number, allowed: readonly number[]): number {
  if (allowed.length === 0) return value;
  const first = allowed[0] ?? value;
  const last = allowed[allowed.length - 1] ?? value;
  const clamped = Math.min(last, Math.max(first, value));
  return nearestAllowedWidth(clamped, allowed);
}

/** Nearest allowed width to a dragged pixel width. */
export function snapImageWidthPx(
  targetPx: number,
  contentWidth: number,
  naturalWidth: number,
): number {
  const allowed = allowedImageWidths(naturalWidth, contentWidth);
  if (!(contentWidth > 0) || !Number.isFinite(targetPx)) return allowed[allowed.length - 1] ?? 100;
  return nearestAllowedWidth((targetPx / contentWidth) * 100, allowed);
}

/** Steps to the adjacent allowed width; null when already at the end. */
export function stepImageWidth(
  current: number,
  delta: -1 | 1,
  allowed: readonly number[],
): number | null {
  if (allowed.length === 0) return null;
  let index = allowed.findIndex((value) => Math.abs(value - current) < 0.0001);
  if (index < 0) index = allowed.indexOf(nearestAllowedWidth(current, allowed));
  const next = index + delta;
  if (index < 0 || next < 0 || next >= allowed.length) return null;
  return allowed[next] ?? null;
}
