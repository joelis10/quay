import { describe, expect, it } from "vitest";
import {
  PANEL_HEIGHT_MAX,
  PANEL_HEIGHT_MIN,
  snapHeight,
  snapWidthFromPx,
  spanWidthPx,
  stepHeight,
  stepWidth,
  widthLabel,
} from "./resize";

describe("panel resize maths", () => {
  it("maps the four widths to 4, 6, 8 and 12 columns", () => {
    expect(widthLabel("third")).toBe("⅓");
    expect(widthLabel("half")).toBe("½");
    expect(widthLabel("twoThirds")).toBe("⅔");
    expect(widthLabel("full")).toBe("Full");
    expect(spanWidthPx(4, 1200)).toBeCloseTo(389.33, 1);
    expect(spanWidthPx(12, 1200)).toBe(1200);
  });

  it("snaps a dragged pixel width to the nearest grid width", () => {
    expect(snapWidthFromPx(390, 1200)).toBe("third");
    expect(snapWidthFromPx(560, 1200)).toBe("half");
    expect(snapWidthFromPx(800, 1200)).toBe("twoThirds");
    expect(snapWidthFromPx(1100, 1200)).toBe("full");
  });

  it("steps width through the snaps", () => {
    expect(stepWidth("third", 1)).toBe("half");
    expect(stepWidth("half", -1)).toBe("third");
    expect(stepWidth("third", -1)).toBeNull();
    expect(stepWidth("full", 1)).toBeNull();
  });

  it("snaps, clamps and steps height in 40px increments", () => {
    expect(snapHeight(0)).toBe(PANEL_HEIGHT_MIN);
    expect(snapHeight(319)).toBe(320);
    expect(snapHeight(320)).toBe(320);
    expect(snapHeight(334)).toBe(320);
    expect(snapHeight(339)).toBe(320);
    expect(snapHeight(340)).toBe(360);
    expect(snapHeight(9999)).toBe(PANEL_HEIGHT_MAX);
    expect(stepHeight(320, 1)).toBe(360);
    expect(stepHeight(360, -1)).toBe(320);
    expect(stepHeight(PANEL_HEIGHT_MAX, 1)).toBe(PANEL_HEIGHT_MAX);
  });
});
