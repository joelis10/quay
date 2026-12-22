import type { CSSProperties } from "react";

/** Design surfaces: the text contrast target is checked against these. */
export const LIGHT_SURFACE = "#ffffff";
export const DARK_SURFACE = "#1b1f24";
export const DEFAULT_ACCENT = "#1d6b57";

export type Rgb = [number, number, number];

export type AccentTokens = {
  accent: string;
  hover: string;
  onAccent: string;
  soft: string;
  ink: string;
};

const PINE_LIGHT: AccentTokens = {
  accent: "#1d6b57",
  hover: "#175747",
  onAccent: "#ffffff",
  soft: "#d8eae3",
  ink: "#145140",
};

const PINE_DARK: AccentTokens = {
  accent: "#52ad8f",
  hover: "#66bd9f",
  onAccent: "#0b1a15",
  soft: "#1c3830",
  ink: "#93d5bd",
};

/** Accepts `#rgb` or `#rrggbb` (optional `#`) and returns lower-case `#rrggbb`. */
export function normaliseHex(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const raw = input.trim();
  const hex = raw.startsWith("#") ? raw.slice(1) : raw;
  if (!/^[0-9a-fA-F]+$/.test(hex)) return null;
  if (hex.length === 3) {
    return `#${hex
      .split("")
      .map((char) => char + char)
      .join("")
      .toLowerCase()}`;
  }
  if (hex.length === 6) return `#${hex.toLowerCase()}`;
  return null;
}

export function parseHex(input: string): Rgb | null {
  const hex = normaliseHex(input);
  if (!hex) return null;
  const value = Number.parseInt(hex.slice(1), 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

export function rgbToHex(rgb: Rgb): string {
  return `#${rgb
    .map((channel) =>
      Math.max(0, Math.min(255, Math.round(channel)))
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

export function rgbToHsv(rgb: Rgb): [number, number, number] {
  const [r0, g0, b0] = rgb;
  const r = r0 / 255;
  const g = g0 / 255;
  const b = b0 / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  let h = 0;
  if (delta !== 0) {
    if (max === r) h = ((g - b) / delta) % 6;
    else if (max === g) h = (b - r) / delta + 2;
    else h = (r - g) / delta + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return [h, max === 0 ? 0 : delta / max, max];
}

export function hsvToRgb(h: number, s: number, v: number): Rgb {
  const hue = ((h % 360) + 360) % 360;
  const c = v * s;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = v - c;
  const [r, g, b] =
    hue < 60
      ? [c, x, 0]
      : hue < 120
        ? [x, c, 0]
        : hue < 180
          ? [0, c, x]
          : hue < 240
            ? [0, x, c]
            : hue < 300
              ? [x, 0, c]
              : [c, 0, x];
  return [(r + m) * 255, (g + m) * 255, (b + m) * 255];
}

export function hexToHsv(hex: string): [number, number, number] {
  return rgbToHsv(parseHex(hex) ?? [0, 0, 0]);
}

export function rgbToHsl(rgb: Rgb): [number, number, number] {
  const [r0, g0, b0] = rgb;
  const r = r0 / 255;
  const g = g0 / 255;
  const b = b0 / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const delta = max - min;
  if (delta === 0) return [0, 0, l];
  const s = l > 0.5 ? delta / (2 - max - min) : delta / (max + min);
  let h: number;
  if (max === r) h = (g - b) / delta + (g < b ? 6 : 0);
  else if (max === g) h = (b - r) / delta + 2;
  else h = (r - g) / delta + 4;
  h *= 60;
  if (h < 0) h += 360;
  return [h, s, l];
}

export function hslToRgb(h: number, s: number, l: number): Rgb {
  const hue = ((h % 360) + 360) % 360;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = l - c / 2;
  const [r, g, b] =
    hue < 60
      ? [c, x, 0]
      : hue < 120
        ? [x, c, 0]
        : hue < 180
          ? [0, c, x]
          : hue < 240
            ? [0, x, c]
            : hue < 300
              ? [x, 0, c]
              : [c, 0, x];
  return [(r + m) * 255, (g + m) * 255, (b + m) * 255];
}

export function relativeLuminance(rgb: Rgb): number {
  const linear = rgb.map((value) => {
    const channel = value / 255;
    return channel <= 0.04045 ? channel / 12.92 : Math.pow((channel + 0.055) / 1.055, 2.4);
  });
  const [r = 0, g = 0, b = 0] = linear;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(a: Rgb, b: Rgb): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

export function contrastText(a: Rgb, b: Rgb): string {
  return `${contrastRatio(a, b).toFixed(1)}:1`;
}

function roundedHsl(h: number, s: number, l: number): Rgb {
  return parseHex(rgbToHex(hslToRgb(h, s, l))) ?? [0, 0, 0];
}

/** Shifts HSL lightness only, keeping hue and saturation. */
export function shiftLightness(hex: string, delta: number): string {
  const rgb = parseHex(hex);
  if (!rgb) return hex;
  const [h, s, l] = rgbToHsl(rgb);
  return rgbToHex(hslToRgb(h, s, Math.max(0, Math.min(1, l + delta))));
}

/** Mixes `weight` of `first` into `second` (simple sRGB blend). */
export function mixHex(first: string, second: string, weight: number): string {
  const a = parseHex(first) ?? [0, 0, 0];
  const b = parseHex(second) ?? [0, 0, 0];
  const w = Math.max(0, Math.min(1, weight));
  return rgbToHex([
    a[0] * w + b[0] * (1 - w),
    a[1] * w + b[1] * (1 - w),
    a[2] * w + b[2] * (1 - w),
  ]);
}

/**
 * Adjusts lightness (never hue) until `colour` reaches `minRatio` against
 * `background`. Already-readable colours come back unchanged.
 */
export function adjustForContrast(colour: string, background: string, minRatio = 4.5): string {
  const fg = parseHex(colour);
  const bg = parseHex(background);
  if (!fg || !bg) return normaliseHex(colour) ?? colour;
  if (contrastRatio(fg, bg) >= minRatio) return rgbToHex(fg);
  const black: Rgb = [0, 0, 0];
  const white: Rgb = [255, 255, 255];
  const lighten = contrastRatio(white, bg) >= contrastRatio(black, bg);
  const extreme = lighten ? white : black;
  if (contrastRatio(extreme, bg) < minRatio) return rgbToHex(extreme);
  const [h, s, l] = rgbToHsl(fg);
  let low = lighten ? l : 0;
  let high = lighten ? 1 : l;
  let best = extreme;
  for (let i = 0; i < 32; i += 1) {
    const mid = (low + high) / 2;
    const candidate = roundedHsl(h, s, mid);
    if (contrastRatio(candidate, bg) >= minRatio) {
      best = candidate;
      if (lighten) high = mid;
      else low = mid;
    } else if (lighten) {
      low = mid;
    } else {
      high = mid;
    }
  }
  if (contrastRatio(best, bg) < minRatio) {
    const step = lighten ? 1 / 255 : -1 / 255;
    let current = l;
    for (let i = 0; i <= 255; i += 1) {
      current += step;
      if (current < 0 || current > 1) return rgbToHex(extreme);
      const candidate = roundedHsl(h, s, current);
      if (contrastRatio(candidate, bg) >= minRatio) return rgbToHex(candidate);
    }
    return rgbToHex(extreme);
  }
  return rgbToHex(best);
}

/** Below this contrast with the surface, a filled mark (dot, logo tile) gets a faint edge. */
const EDGE_RATIO = 1.6;

/** Edge colour for a fill that would blend into the surface, or `transparent`. */
export function edgeFor(colour: string, surface: string): string {
  const fg = parseHex(colour);
  const bg = parseHex(surface);
  if (!fg || !bg || contrastRatio(fg, bg) >= EDGE_RATIO) return "transparent";
  const light = contrastRatio([255, 255, 255], bg) >= contrastRatio([0, 0, 0], bg);
  return light ? "rgba(255, 255, 255, 0.3)" : "rgba(0, 0, 0, 0.2)";
}

/**
 * CSS variables for a Space colour: raw colour for tints and fills, readable
 * ink per theme, ink for text on the fill, and an edge per theme for fills
 * that would otherwise vanish (a near-black logo in dark mode, say).
 */
export function spaceStyle(colour: string): CSSProperties {
  const base = normaliseHex(colour);
  if (!base) return { "--c": colour } as CSSProperties;
  return {
    "--c": colour,
    "--c-ink": adjustForContrast(base, LIGHT_SURFACE, 4.5),
    "--c-ink-dark": adjustForContrast(base, DARK_SURFACE, 4.5),
    "--c-on": bestInkOn(base),
    "--c-edge": edgeFor(base, LIGHT_SURFACE),
    "--c-edge-dark": edgeFor(base, DARK_SURFACE),
  } as CSSProperties;
}

function bestInkOn(background: string, darkInk = "#0b1a15", lightInk = "#ffffff"): string {
  const bg = parseHex(background);
  const dark = parseHex(darkInk);
  const light = parseHex(lightInk);
  if (!bg || !dark || !light) return lightInk;
  return contrastRatio(bg, dark) >= contrastRatio(bg, light) ? darkInk : lightInk;
}

/** Derives the full accent variable set for both themes from one colour. */
export function accentPalette(colour: string): { light: AccentTokens; dark: AccentTokens } {
  const accent = normaliseHex(colour) ?? DEFAULT_ACCENT;
  if (accent === DEFAULT_ACCENT) {
    return { light: { ...PINE_LIGHT }, dark: { ...PINE_DARK } };
  }
  const darkAccent = adjustForContrast(accent, DARK_SURFACE, 4.5);
  return {
    light: {
      accent,
      hover: shiftLightness(accent, -0.06),
      onAccent: bestInkOn(accent),
      soft: mixHex(accent, LIGHT_SURFACE, 0.15),
      ink: adjustForContrast(accent, LIGHT_SURFACE, 7),
    },
    dark: {
      accent: darkAccent,
      hover: shiftLightness(darkAccent, 0.06),
      onAccent: bestInkOn(darkAccent),
      soft: mixHex(darkAccent, DARK_SURFACE, 0.22),
      ink: adjustForContrast(darkAccent, DARK_SURFACE, 7),
    },
  };
}

function tokenBlock(tokens: AccentTokens): string {
  return [
    `--accent: ${tokens.accent}`,
    `--accent-hover: ${tokens.hover}`,
    `--on-accent: ${tokens.onAccent}`,
    `--accent-soft: ${tokens.soft}`,
    `--accent-ink: ${tokens.ink}`,
  ].join("; ");
}

export function accentCss(colour: string): string {
  const { light, dark } = accentPalette(colour);
  return [
    `html[data-theme="light"], html:not([data-theme]) { ${tokenBlock(light)}; }`,
    `html[data-theme="dark"] { ${tokenBlock(dark)}; }`,
  ].join("\n");
}

const ACCENT_STYLE_ID = "quay-accent";

/** Applies the accent variables live. Safe to call again whenever it changes. */
export function applyAccent(colour: string): void {
  if (typeof document === "undefined") return;
  let style = document.getElementById(ACCENT_STYLE_ID) as HTMLStyleElement | null;
  if (!style) {
    style = document.createElement("style");
    style.id = ACCENT_STYLE_ID;
    document.head.appendChild(style);
  }
  style.textContent = accentCss(colour);
}
