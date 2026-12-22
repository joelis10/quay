import { describe, expect, it } from "vitest";
import {
  allowedImageWidths,
  defaultImageWidthPct,
  normaliseImageWidthPct,
  snapImageWidthPx,
  stepImageWidth,
} from "./imageResize";

describe("image resize helpers", () => {
  it("never upscales tiny images and uses the real percentage below 25%", () => {
    // 800px composer width.
    expect(defaultImageWidthPct(1, 800)).toBe(0.1);
    expect(defaultImageWidthPct(64, 800)).toBe(8);
    expect(defaultImageWidthPct(300, 800)).toBe(25);
    expect(defaultImageWidthPct(400, 800)).toBe(50);
    expect(defaultImageWidthPct(600, 800)).toBe(75);
    expect(defaultImageWidthPct(800, 800)).toBe(100);
    expect(defaultImageWidthPct(4000, 800)).toBe(100);
    expect(defaultImageWidthPct(640, 0)).toBe(25);
  });

  it("lowers the default width so a new image starts at most 360px tall, never below 25%", () => {
    // 800px composer content width. At 75% a 3000x2000 image is 600px tall,
    // so it starts at 50% (400px wide, 267px tall).
    expect(defaultImageWidthPct(3000, 800, 2000)).toBe(50);
    // 640x320 at 75% is 240px tall and fits.
    expect(defaultImageWidthPct(640, 800, 320)).toBe(75);
    // 1200x4000 is very tall: even 25% is over 360px, but it never drops below 25%.
    expect(defaultImageWidthPct(1200, 800, 4000)).toBe(25);
    // 1000x1000 at 50% would be 400px tall; 25% is 200px.
    expect(defaultImageWidthPct(1000, 800, 1000)).toBe(25);
    // Wide short images keep the natural-width cap.
    expect(defaultImageWidthPct(4000, 800, 100)).toBe(100);
    // Narrow images keep their natural width even when tall.
    expect(defaultImageWidthPct(100, 800, 1000)).toBe(12.5);
  });

  it("caps resize widths at the natural width, adding it as the maximum", () => {
    expect(allowedImageWidths(1, 800)).toEqual([0.1]);
    expect(allowedImageWidths(64, 800)).toEqual([8]);
    expect(allowedImageWidths(300, 800)).toEqual([25, 37.5]);
    expect(allowedImageWidths(400, 800)).toEqual([25, 50]);
    expect(allowedImageWidths(640, 800)).toEqual([25, 50, 75, 80]);
    expect(allowedImageWidths(4000, 800)).toEqual([25, 50, 75, 100]);
    expect(allowedImageWidths(64, 0)).toEqual([25, 50, 75, 100]);
  });

  it("snaps dragged pixel widths to allowed values and never exceeds natural width", () => {
    expect(snapImageWidthPx(100, 800, 4000)).toBe(25);
    expect(snapImageWidthPx(390, 800, 4000)).toBe(50);
    expect(snapImageWidthPx(410, 800, 4000)).toBe(50);
    expect(snapImageWidthPx(610, 800, 4000)).toBe(75);
    expect(snapImageWidthPx(790, 800, 4000)).toBe(100);
    expect(snapImageWidthPx(5000, 800, 4000)).toBe(100);
    expect(snapImageWidthPx(-20, 800, 4000)).toBe(25);
    expect(snapImageWidthPx(300, 800, 300)).toBe(37.5);
    expect(snapImageWidthPx(700, 800, 300)).toBe(37.5);
    expect(snapImageWidthPx(300, 800, 64)).toBe(8);
    expect(snapImageWidthPx(300, 800, 1)).toBe(0.1);
  });

  it("steps between allowed widths and normalises stored values", () => {
    const regular = [25, 50, 75, 100];
    expect(stepImageWidth(25, -1, regular)).toBeNull();
    expect(stepImageWidth(25, 1, regular)).toBe(50);
    expect(stepImageWidth(50, 1, regular)).toBe(75);
    expect(stepImageWidth(100, 1, regular)).toBeNull();
    const capped = [25, 37.5];
    expect(stepImageWidth(25, 1, capped)).toBe(37.5);
    expect(stepImageWidth(37.5, 1, capped)).toBeNull();
    expect(normaliseImageWidthPct(75)).toBe(75);
    expect(normaliseImageWidthPct(37.5)).toBe(37.5);
    expect(normaliseImageWidthPct(8)).toBe(8);
    expect(normaliseImageWidthPct(0.1)).toBe(0.1);
    expect(normaliseImageWidthPct(0)).toBeNull();
    expect(normaliseImageWidthPct(101)).toBeNull();
    expect(normaliseImageWidthPct(null)).toBeNull();
  });
});
