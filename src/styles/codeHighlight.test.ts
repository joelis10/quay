import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const tokens = readFileSync(resolve(process.cwd(), "src/styles/tokens.css"), "utf8");
const ticket = readFileSync(resolve(process.cwd(), "src/styles/ticket.css"), "utf8");

type Rgb = [number, number, number];

function parseHex(value: string): Rgb {
  const digits = value.replace("#", "");
  return [
    Number.parseInt(digits.slice(0, 2), 16),
    Number.parseInt(digits.slice(2, 4), 16),
    Number.parseInt(digits.slice(4, 6), 16),
  ];
}

function mix(fg: Rgb, bg: Rgb, amount: number): Rgb {
  return [
    Math.round(fg[0] * amount + bg[0] * (1 - amount)),
    Math.round(fg[1] * amount + bg[1] * (1 - amount)),
    Math.round(fg[2] * amount + bg[2] * (1 - amount)),
  ];
}

function luminance(rgb: Rgb): number {
  const parts = rgb.map((value) => {
    const channel = value / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return (parts[0] ?? 0) * 0.2126 + (parts[1] ?? 0) * 0.7152 + (parts[2] ?? 0) * 0.0722;
}

function contrast(a: Rgb, b: Rgb): number {
  const light = Math.max(luminance(a), luminance(b));
  const dark = Math.min(luminance(a), luminance(b));
  return (light + 0.05) / (dark + 0.05);
}

function themeBlock(selector: string): string {
  const start = tokens.indexOf(selector);
  expect(start).toBeGreaterThan(-1);
  const open = tokens.indexOf("{", start);
  const close = tokens.indexOf("}", open);
  return tokens.slice(open + 1, close);
}

function variable(block: string, name: string): string {
  const match = new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})`).exec(block);
  expect(match, name).not.toBeNull();
  return match?.[1] ?? "#000000";
}

const CODE_VARS = [
  "--code-comment",
  "--code-keyword",
  "--code-string",
  "--code-number",
  "--code-function",
  "--code-tag",
  "--code-attr",
  "--code-punctuation",
  "--code-operator",
];

describe("code highlighting palette", () => {
  const light = themeBlock(":root {");
  const dark = themeBlock('[data-theme="dark"] {');

  it("defines every token colour in light and dark themes with readable contrast", () => {
    const lightBg = mix(parseHex(variable(light, "--text")), parseHex(variable(light, "--surface")), 0.05);
    const darkBg = mix(parseHex(variable(dark, "--text")), parseHex(variable(dark, "--surface")), 0.05);
    for (const name of CODE_VARS) {
      const lightContrast = contrast(parseHex(variable(light, name)), lightBg);
      const darkContrast = contrast(parseHex(variable(dark, name)), darkBg);
      expect(lightContrast, `light ${name}`).toBeGreaterThanOrEqual(4.5);
      expect(darkContrast, `dark ${name}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("styles every category in shared code blocks, with muted italic comments and no decoration effects", () => {
    for (const category of [
      "comment",
      "keyword",
      "string",
      "number",
      "function",
      "tag",
      "attr",
      "punctuation",
      "operator",
    ]) {
      expect(ticket).toContain(`pre.adf-code .tok-${category} {`);
    }
    expect(ticket).toContain("pre.adf-code .tok-comment { color: var(--code-comment); font-style: italic; }");
    const rules = ticket.slice(ticket.indexOf("pre.adf-code .tok-comment"), ticket.indexOf(".adf-inline-code"));
    expect(rules).not.toMatch(/gradient|glow|shadow|animation|transition/);
  });
});
