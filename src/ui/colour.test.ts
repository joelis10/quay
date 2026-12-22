import { afterEach, describe, expect, it } from "vitest";
import {
  accentCss,
  accentPalette,
  adjustForContrast,
  contrastRatio,
  DARK_SURFACE,
  DEFAULT_ACCENT,
  edgeFor,
  LIGHT_SURFACE,
  normaliseHex,
  parseHex,
  spaceStyle,
} from "./colour";

function rgb(hex: string) {
  const parsed = parseHex(hex);
  if (!parsed) throw new Error(`bad hex ${hex}`);
  return parsed;
}

afterEach(() => {
  document.getElementById("quay-accent")?.remove();
  delete document.documentElement.dataset.theme;
});

describe("colour helpers", () => {
  it("validates and normalises hex input", () => {
    expect(normaliseHex("#1d6b57")).toBe("#1d6b57");
    expect(normaliseHex("ABC")).toBe("#aabbcc");
    expect(normaliseHex(" #ABC ")).toBe("#aabbcc");
    expect(normaliseHex("#12345")).toBeNull();
    expect(normaliseHex("#gggggg")).toBeNull();
    expect(normaliseHex("")).toBeNull();
    expect(normaliseHex(42)).toBeNull();
  });

  it("adjusts lightness only until text contrast reaches 4.5:1", () => {
    const bright = "#f29b4a";
    const adjusted = adjustForContrast(bright, LIGHT_SURFACE, 4.5);
    expect(contrastRatio(rgb(adjusted), rgb(LIGHT_SURFACE))).toBeGreaterThanOrEqual(4.5);
    const s = spaceStyle(bright) as Record<string, string>;
    const ink = s["--c-ink"] ?? "";
    const inkDark = s["--c-ink-dark"] ?? "";
    expect(contrastRatio(rgb(ink), rgb(LIGHT_SURFACE))).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(rgb(inkDark), rgb(DARK_SURFACE))).toBeGreaterThanOrEqual(4.5);

    const dark = "#143c33";
    const lightened = adjustForContrast(dark, DARK_SURFACE, 4.5);
    expect(contrastRatio(rgb(lightened), rgb(DARK_SURFACE))).toBeGreaterThanOrEqual(4.5);

    // Readable colours are left alone.
    expect(adjustForContrast("#1d6b57", LIGHT_SURFACE, 4.5)).toBe("#1d6b57");
  });

  it("keeps pine's exact light and dark token values", () => {
    const palette = accentPalette(DEFAULT_ACCENT);
    expect(palette.light).toEqual({
      accent: "#1d6b57",
      hover: "#175747",
      onAccent: "#ffffff",
      soft: "#d8eae3",
      ink: "#145140",
    });
    expect(palette.dark).toEqual({
      accent: "#52ad8f",
      hover: "#66bd9f",
      onAccent: "#0b1a15",
      soft: "#1c3830",
      ink: "#93d5bd",
    });
    const css = accentCss(DEFAULT_ACCENT);
    expect(css).toContain("--accent: #1d6b57");
    expect(css).toContain("--accent: #52ad8f");
    expect(css).toContain('html[data-theme="dark"]');
  });

  it("derives both themes from a non-pine accent", () => {
    const palette = accentPalette("#0f7c86");
    expect(palette.light.accent).toBe("#0f7c86");
    expect(palette.dark.accent).not.toBe("#0f7c86");
    expect(contrastRatio(rgb(palette.dark.accent), rgb(DARK_SURFACE))).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(rgb(palette.light.ink), rgb(LIGHT_SURFACE))).toBeGreaterThanOrEqual(4.5);
    expect(palette.light.hover).not.toBe(palette.light.accent);
    expect(palette.dark.soft).not.toBe(palette.dark.accent);
  });
});

describe("edgeFor", () => {
  it("adds an edge only when a fill would vanish into the surface", () => {
    // A near-black logo colour from a real Space: invisible on dark, fine on light.
    expect(edgeFor("#111038", DARK_SURFACE)).toBe("rgba(255, 255, 255, 0.3)");
    expect(edgeFor("#111038", LIGHT_SURFACE)).toBe("transparent");
    // A pale one: the other way round.
    expect(edgeFor("#eef4ff", LIGHT_SURFACE)).toBe("rgba(0, 0, 0, 0.2)");
    expect(edgeFor("#eef4ff", DARK_SURFACE)).toBe("transparent");
    expect(edgeFor("#1d6b57", LIGHT_SURFACE)).toBe("transparent");
    const vars = spaceStyle("#111038") as Record<string, string>;
    expect(vars["--c-edge-dark"]).toBe("rgba(255, 255, 255, 0.3)");
    expect(vars["--c-on"]).toBe("#ffffff");
  });
});
